// Retrieval: finds a plugin's rows by meaning as well as by words, as the `retrieval` service.
// Each caller's items live in an index of their own (`index/<caller>.sqlite`), apart from every
// other caller's; embeddings come from oMLX (src/embedder.ts). When oMLX or its model isn't there,
// search still answers, by words alone, and says so (`mode: "words"`).
import { dataDir, InvalidInput, type Context, type Node, type PluginDefinition, type ServiceCaller } from "@toolbelt/sdk";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { FakeEmbedder, OmlxEmbedder, type Embedder, type EmbedderState } from "./embedder";
import { rank } from "./rank";
import { DEFAULT_MODEL, endpointOf, loadSettings, modelOf, OMLX_ADDRESS, OMLX_API_KEY, saveSettings, type Settings } from "./settings";
import { Index, LIMITS, type Item } from "./store";
/** How often an unavailable embedder is checked again, and pending chunks retried. */
const RETRY_MS = 60_000;
/** A query waits at most this long for its embedding before answering by words. */
const QUERY_MS = 3_000;

/** The plugin, with state of its own (one per process; tests make several). */
export function retrieval(): PluginDefinition {
	function forget(caller: Pick<ServiceCaller, "plugin" | "repo">) {
		const file = fileOf(caller);
		indexes.get(file)?.index.close();
		indexes.delete(file);
		if (existsSync(file)) Index.delete(file);
	}

	let settings: Settings = loadSettings();
	let embedder: Embedder;
	let status: EmbedderState = { state: "unavailable", model: modelOf(settings), reason: "Not checked yet" };
	const indexes = new Map<string, { caller: ServiceCaller; index: Index }>();
	let retry: ReturnType<typeof setTimeout> | undefined;
	let embedding: Promise<void> | null = null;

	/** A caller's index file: its plugin id and a short hash of its publisher, so another publisher's plugin with the same id gets its own. */
	const fileOf = (caller: Pick<ServiceCaller, "plugin" | "repo">) => join(dataDir(), "index", `${caller.plugin}-${Bun.hash(caller.repo.toLowerCase()).toString(16).slice(0, 8)}.sqlite`);
	/** Opens a caller's index on its first call; what an earlier run left without vectors is embedded then. */
	function indexOf(caller: ServiceCaller, ctx: Context) {
		const file = fileOf(caller);
		let open = indexes.get(file);
		if (!open) {
			indexes.set(file, (open = { caller, index: new Index(file) }));
			if (status.state === "ready") void embedPending(ctx);
		}
		return open.index;
	}

	function makeEmbedder(ctx: Context): Embedder {
		if (ctx.sandbox) return new FakeEmbedder(`fake:${modelOf(settings)}`);
		// Read from the Keychain each time it's used, so a key the person saves or removes counts at once.
		const key = async () => (await ctx.secrets.get(OMLX_API_KEY).catch(() => null)) ?? "";
		return new OmlxEmbedder(endpointOf(settings), modelOf(settings), key);
	}

	/** Checks the embedder, then embeds what's pending in every open index; tries again later on failure. */
	/** The check in progress: a search waits for it (up to `QUERY_MS`) rather than answer "not checked yet". */
	let checking: Promise<void> | null = null;
	function refresh(ctx: Context) {
		checking = check(ctx).finally(() => (checking = null));
		return checking;
	}
	async function check(ctx: Context) {
		clearTimeout(retry);
		status = await embedder.check();
		ctx.invalidate();
		if (status.state === "ready") await embedPending(ctx);
		else retry = setTimeout(() => void refresh(ctx), RETRY_MS);
	}

	/**
	 * Embeds what's pending in every open index, one run at a time. A call during a run asks for one more
	 * pass, so items upserted into an index the run has already passed aren't left without vectors.
	 */
	let again = false;
	function embedPending(ctx: Context) {
		again = true;
		// `.finally` runs after the assignment, even when the run has nothing to await; a call that came
		// after the run's last pass but before it settled starts the next one.
		embedding ??= run(ctx).finally(() => {
			embedding = null;
			if (again) void embedPending(ctx);
		});
		return embedding;
	}
	async function run(ctx: Context) {
		try {
			while (again) {
				again = false;
				for (const { index } of indexes.values())
					for (let batch = index.pending(embedder.model, 32); batch.length; batch = index.pending(embedder.model, 32)) {
						const vectors = await embedder.embed(batch.map((c) => c.text), "document");
						index.setVectors(embedder.model, batch.map((c, i) => ({ chunk: c.rowid, v: vectors[i]! })));
						// The configured model changed: the old one's vectors go once the new one works.
						index.dropOtherModels(embedder.model);
						ctx.invalidate();
					}
			}
		} catch (e) {
			again = false;
			status = { state: "unavailable", model: embedder.model, reason: (e as Error).message };
			ctx.invalidate();
			clearTimeout(retry);
			retry = setTimeout(() => void refresh(ctx), RETRY_MS);
		}
	}

	// ── params ──────────────────────────────────────────────────────────────
	const object = (p: unknown) => {
		if (!p || typeof p !== "object" || Array.isArray(p)) throw new InvalidInput("params must be an object");
		return p as Record<string, unknown>;
	};
	const text = (v: unknown, what: string, max: number, optional = false) => {
		if (optional && v === undefined) return undefined;
		if (typeof v !== "string" || v.length > max) throw new InvalidInput(`${what} must be text of at most ${max} characters`);
		return v;
	};
	function items(p: unknown): Item[] {
		const list = object(p).items;
		if (!Array.isArray(list) || list.length > LIMITS.items) throw new InvalidInput(`items must be a list of at most ${LIMITS.items}`);
		return list.map((x, i) => {
			const o = object(x);
			const id = text(o.id, `items[${i}].id`, LIMITS.id)!;
			if (!id) throw new InvalidInput(`items[${i}].id is empty`);
			return { id, title: text(o.title, `items[${i}].title`, LIMITS.title, true), text: text(o.text, `items[${i}].text`, LIMITS.text)! };
		});
	}

	function screen(): Node {
		const rows = [...indexes.values()].map(({ caller, index }) => {
			const c = index.counts(embedder.model);
			return { id: caller.plugin, cells: { plugin: caller.name, items: c.items, embedded: c.chunks ? `${Math.round((100 * c.embedded) / c.chunks)}%` : "—" } };
		});
		return {
			type: "page",
			children: [
				{
					type: "card",
					title: "Embeddings",
					children: [
						{
							type: "text",
							text:
								status.state !== "ready"
									? `Finding by words only: ${status.reason}.`
									: embedder instanceof FakeEmbedder
										? `Sandbox mode: finding by meaning with a stand-in for ${modelOf(settings)}, without oMLX (${status.dims} dimensions).`
										: `Finding by meaning with ${status.model} through oMLX (${status.dims} dimensions).`,
						},
						{
							type: "form",
							id: "settings",
							fields: [
								{ type: "text", id: "endpoint", label: "oMLX address", value: settings.endpoint, placeholder: OMLX_ADDRESS, description: "Leave empty for oMLX's usual address on this Mac." },
								{ type: "text", id: "key", label: "API key", value: "", secret: OMLX_API_KEY, placeholder: "If the server has one", description: "Kept in your Mac's Keychain by ToolBelt." },
								{
									type: "text",
									id: "model",
									label: "Embedding model",
									value: settings.model,
									placeholder: DEFAULT_MODEL,
									description: "An embedding model as oMLX lists it. Leave empty for EmbeddingGemma 2. Another model embeds everything again.",
								},
							],
						},
					],
				},
				{
					type: "card",
					title: "Indexes",
					children: rows.length
						? [{ type: "table", id: "indexes", columns: [{ key: "plugin", title: "Plugin" }, { key: "items", title: "Items", align: "right" }, { key: "embedded", title: "By meaning", align: "right" }], rows }]
						: [{ type: "text", text: "No plugin has indexed anything yet. Plugins that use Find by meaning appear here once you allow them in Settings → Plugins." }],
				},
			],
		};
	}

	return {
		history: { exclude: ["index"] },
		forms: { settings: { effect: "write" } },
		render: { "screen:main": () => screen() },
		start: (ctx) => {
			embedder = makeEmbedder(ctx);
			// Indexes left from earlier runs open as their callers call again; probes check nothing.
			if (ctx.mode === "active") void refresh(ctx);
		},
		stop: () => {
			clearTimeout(retry);
			for (const { index } of indexes.values()) index.close();
		},
		onEvent: async (_surface, name, payload, ctx) => {
			if (name !== "field") return;
			const { form, field, value } = payload as { form?: string; field?: string; value?: unknown };
			if (form !== "settings") return;
			// ToolBelt saved or removed the key in the Keychain: oMLX may answer now, or not any more.
			if (field === "key") return void refresh(ctx);
			if ((field === "endpoint" || field === "model") && typeof value === "string") {
				const before = settings;
				settings = { ...settings, [field]: value.trim() };
				saveSettings(settings);
				// Typing out the usual address or model changes nothing that's in use.
				if (endpointOf(settings) === endpointOf(before) && modelOf(settings) === modelOf(before)) return void ctx.invalidate();
				embedder = makeEmbedder(ctx);
				void refresh(ctx);
			}
		},
		services: {
			retrieval: {
				methods: {
					/** `{ items: [{ id, title?, text }] }`: adds or replaces them; returns how many changed. */
					upsert: (params, { caller }, ctx) => {
						const changed = indexOf(caller, ctx).upsert(items(params));
						if (changed && status.state === "ready") void embedPending(ctx);
						ctx.invalidate();
						return { changed };
					},
					/** `{ ids: [...] }` */
					remove: (params, { caller }, ctx) => {
						const ids = object(params).ids;
						if (!Array.isArray(ids) || ids.length > 1000 || ids.some((x) => typeof x !== "string")) throw new InvalidInput("ids must be a list of at most 1000 ids");
						const removed = indexOf(caller, ctx).remove(ids as string[]);
						ctx.invalidate();
						return { removed };
					},
					/**
					 * `{ query, limit? }` → `{ mode, reason?, hits: [{ id, title, passage, why, score }] }`.
					 * `mode` "meaning" also uses embeddings; "words" when they aren't available (`reason`).
					 */
					search: async (params, { caller }, ctx) => {
						const p = object(params);
						const query = text(p.query, "query", LIMITS.query)!.trim();
						const limit = p.limit === undefined ? 10 : Number(p.limit);
						if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.results) throw new InvalidInput(`limit must be 1–${LIMITS.results}`);
						if (!query) return { mode: "words", hits: [] };
						const index = indexOf(caller, ctx);
						if (checking) await Promise.race([checking, Bun.sleep(QUERY_MS)]);
						let vector: Float32Array | null = null;
						let reason = status.state === "ready" ? undefined : status.reason;
						if (status.state === "ready")
							try {
								vector = (await Promise.race([embedder.embed([query], "query"), Bun.sleep(QUERY_MS).then(() => Promise.reject(new Error("oMLX didn't answer in time")))]))[0]!;
							} catch (e) {
								reason = (e as Error).message;
							}
						const hits = rank(index, query, vector, embedder.model, limit);
						return vector ? { mode: "meaning", hits } : { mode: "words", reason, hits };
					},
					/** → `{ state, model, dims? or reason, items, chunks, embedded }` for this caller's index. */
					status: async (_params, { caller }, ctx) => {
						const index = indexOf(caller, ctx);
						if (checking) await Promise.race([checking, Bun.sleep(QUERY_MS)]);
						return { ...status, ...index.counts(embedder.model) };
					},
					/** Deletes everything this caller indexed. */
					clear: (_params, { caller }, ctx) => {
						forget(caller);
						ctx.invalidate();
						return {};
					},
				},
				forget: (caller, ctx) => {
					forget(caller);
					ctx.invalidate();
				},
			},
		},
	};
}
