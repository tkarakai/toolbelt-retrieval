// Retrieval: finds a plugin's rows by meaning as well as by words, as the `retrieval` service.
// Each caller's items live in an index of their own (`index/<caller>.sqlite`), apart from every
// other caller's; embeddings come from oMLX (src/embedder.ts). When oMLX or its model isn't there,
// search still answers, by words alone, and says so (`mode: "words"`). What it does (syncs, embedding,
// deletions, how searches answer) is kept on its screen and in its log (src/activity.ts).
import { dataDir, InvalidInput, type Cell, type Context, type Node, type PluginDefinition, type ServiceCaller } from "@toolbelt/sdk";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Activity, shortReason } from "./activity";
import { FakeEmbedder, OmlxEmbedder, type Embedder, type EmbedderState } from "./embedder";
import { rank } from "./rank";
import { DEFAULT_MODEL, endpointOf, loadSettings, modelOf, OMLX_ADDRESS, OMLX_API_KEY, saveSettings, type Settings } from "./settings";
import { Index, LIMITS, type Item } from "./store";
/** How often an unavailable embedder is checked again, and pending chunks retried. */
const RETRY_MS = 60_000;
/** A query waits at most this long for its embedding before answering by words. */
const QUERY_MS = 3_000;
/** An embedding run of at least this many passages in one index goes on the screen; smaller ones only in the log. */
const NOTABLE = 20;
const NOT_CHECKED = "Not checked yet";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const possessive = (name: string) => (name.endsWith("s") ? `${name}'` : `${name}'s`);

/** Tests pass their own log and clock; ToolBelt's plugin log is stderr. */
export type Options = { log?: (line: string) => void; now?: () => number };

/** The plugin, with state of its own (one per process; tests make several). */
export function retrieval(options: Options = {}): PluginDefinition {
	/** Deletes a caller's index: `by` the person (ToolBelt's `forget`) or the caller itself (`clear`). */
	function forget(caller: ServiceCaller, by: "person" | "caller") {
		const file = fileOf(caller);
		const key = basename(file);
		const name = activity.known[key]?.name ?? caller.name;
		const open = indexes.get(file);
		const existed = !!open || existsSync(file);
		let items = 0;
		if (existed) {
			const index = open?.index ?? new Index(file);
			items = index.counts(embedder.model).items;
			index.close();
		}
		indexes.delete(file);
		announced.delete(file);
		if (existed) Index.delete(file);
		activity.forgot(key);
		if (!existed) return activity.note(`${name}: no index to delete`);
		activity.add(`Deleted ${possessive(name)} index (${plural(items, "item")})`, { key, detail: by === "person" ? "At your request in ToolBelt" : `At ${possessive(name)} request` });
	}

	let settings: Settings = loadSettings();
	let embedder: Embedder;
	let status: EmbedderState = { state: "unavailable", model: modelOf(settings), reason: NOT_CHECKED };
	const activity = new Activity(join(dataDir(), "activity", "activity.json"), options.log, options.now);
	/** Indexes whose next finished embedding goes on the screen: after a stop, or a new model. */
	const announced = new Set<string>();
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
		open.caller = caller;
		activity.opened(basename(file), caller);
		return open.index;
	}
	/** Passages that have no vector from the configured model yet, in every open index. */
	function pending() {
		let n = 0;
		for (const { index } of indexes.values()) {
			const c = index.counts(embedder.model);
			n += c.chunks - c.embedded;
		}
		return n;
	}

	/**
	 * Sets how searches answer, and records it when it changed (or the person hasn't seen it yet): an
	 * entry on the screen when it differs from the last one recorded, else a line in the log once
	 * after a start.
	 */
	let told = false;
	function setStatus(next: EmbedderState, ctx: Context) {
		status = next;
		ctx.invalidate();
		if (next.state === "unavailable" && next.reason === NOT_CHECKED) return;
		let text: string;
		let detail: string;
		let recorded: boolean;
		if (next.state === "ready") {
			text = "Searches find by meaning";
			detail = `With ${next.model}`;
			recorded = activity.mode({ mode: "meaning", model: next.model }, text, { detail, tone: "success" });
		} else {
			const left = pending();
			text = left ? "Embedding stopped: searches find by words only" : "Searches find by words only";
			detail = left ? `${next.reason} (${plural(left, "passage")} to go)` : next.reason;
			recorded = activity.mode({ mode: "words", reason: next.reason }, text, { detail, tone: "warning" });
			// Embedding that stopped says so on the screen when it finishes.
			if (recorded)
				for (const [file, { index }] of indexes) {
					const c = index.counts(embedder.model);
					if (c.embedded < c.chunks) announced.add(file);
				}
		}
		if (!recorded && !told) activity.note(text, detail);
		told = true;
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
		setStatus(await embedder.check(), ctx);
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
				for (const [file, { caller, index }] of indexes) {
					const model = embedder.model;
					const before = index.counts(model).embedded;
					let done = 0;
					for (let batch = index.pending(model, 32); batch.length; batch = index.pending(model, 32)) {
						const vectors = await embedder.embed(batch.map((c) => c.text), "document");
						// Deleted while its passages were embedded, or the model changed: nothing to keep.
						if (indexes.get(file)?.index !== index || embedder.model !== model) break;
						index.setVectors(model, batch.map((c, i) => ({ chunk: c.rowid, v: vectors[i]! })));
						// The configured model changed: the old one's vectors go once the new one works.
						index.dropOtherModels(model);
						done += batch.length;
						ctx.invalidate();
					}
					if (done && indexes.get(file)?.index === index && embedder.model === model && !index.pending(model, 1).length) finished(file, caller, done, before);
				}
			}
		} catch (e) {
			again = false;
			setStatus({ state: "unavailable", model: embedder.model, reason: (e as Error).message }, ctx);
			clearTimeout(retry);
			retry = setTimeout(() => void refresh(ctx), RETRY_MS);
		}
	}

	/**
	 * An index has every passage embedded. On the screen when it's worth knowing: its first
	 * embedding, a large one, or one that finishes what stopped or a new model started; otherwise
	 * only in the log.
	 */
	function finished(file: string, caller: ServiceCaller, done: number, before: number) {
		const text = `${caller.name}: embedding finished`;
		const detail = `${plural(done, "passage")} with ${embedder.model}`;
		const told = announced.delete(file);
		if (told || before === 0 || done >= NOTABLE) activity.add(text, { detail, key: basename(file), tone: "success" });
		else activity.note(text, detail);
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

	/** How much of an index finds by meaning: all of it, how far embedding has got, or where it stopped and why. */
	function meaningCell(c: { chunks: number; embedded: number }): Cell {
		if (!c.chunks) return "—";
		if (c.embedded >= c.chunks) return "100%";
		const progress = `${c.embedded} of ${c.chunks}`;
		if (status.state === "ready") return { text: `Embedding ${progress}` };
		if (status.reason === NOT_CHECKED) return { text: progress, sub: "Checking oMLX" };
		return { text: `Stopped at ${progress}`, tone: "warning", sub: shortReason(status.reason) };
	}

	function screen(ctx: Context): Node {
		const rows = [...indexes].map(([file, { caller, index }]) => {
			const c = index.counts(embedder.model);
			const updated = activity.known[basename(file)]?.updated;
			return { id: caller.plugin, cells: { plugin: caller.name, items: c.items, embedded: meaningCell(c), updated: updated ? { text: "", at: updated } : "—" } };
		});
		const collapsible = ctx.capabilities.has("ui.collapsible-cards");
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
						? [
								{
									type: "table",
									id: "indexes",
									columns: [
										{ key: "plugin", title: "Plugin" },
										{ key: "items", title: "Items", align: "right" },
										{ key: "embedded", title: "By meaning", align: "right" },
										{ key: "updated", title: "Updated", align: "right" },
									],
									rows,
								},
							]
						: [{ type: "text", text: "No plugin has indexed anything yet. Plugins that use Find by meaning appear here once you allow them in Settings → Plugins." }],
				},
				{
					type: "card",
					id: "activity",
					title: "Activity",
					...(collapsible && { collapsible: true, open: true }),
					children: [
						{
							type: "list",
							id: "activity",
							items: activity.entries.map((e) => ({ id: String(e.id), title: e.text, ...(e.detail && { subtitle: e.detail }), metaAt: e.at, dot: e.tone ?? "muted" })),
							empty: { title: "Nothing yet", description: "Plugins' syncs, embedding and how searches answer show here." },
						},
					],
				},
			],
		};
	}

	return {
		// The indexes are rebuilt from what callers send, and the activity is a record, not data to restore.
		history: { exclude: ["index", "activity"] },
		forms: { settings: { effect: "write" } },
		render: { "screen:main": (ctx) => screen(ctx) },
		start: (ctx) => {
			embedder = makeEmbedder(ctx);
			// Probes check nothing and open nothing.
			if (ctx.mode !== "active") return;
			// The indexes of callers it knows open now, so the screen shows them and what's left of
			// their embedding goes on; others open when their callers call again.
			for (const [key, known] of Object.entries(activity.known)) {
				const caller = { plugin: known.plugin, name: known.name, repo: known.repo };
				const file = fileOf(caller);
				if (basename(file) === key && existsSync(file) && !indexes.has(file)) indexes.set(file, { caller, index: new Index(file) });
			}
			void refresh(ctx);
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
			if (field === "key") {
				activity.add(value === false ? "oMLX API key removed" : "oMLX API key saved in the Keychain");
				return void refresh(ctx);
			}
			if ((field === "endpoint" || field === "model") && typeof value === "string") {
				const before = settings;
				settings = { ...settings, [field]: value.trim() };
				saveSettings(settings);
				// Typing out the usual address or model changes nothing that's in use.
				if (endpointOf(settings) === endpointOf(before) && modelOf(settings) === modelOf(before)) return void ctx.invalidate();
				if (endpointOf(settings) !== endpointOf(before)) activity.add("oMLX address changed", { detail: endpointOf(settings) });
				if (modelOf(settings) !== modelOf(before)) {
					let passages = 0;
					for (const [file, { index }] of indexes) {
						passages += index.counts(embedder.model).chunks;
						announced.add(file);
					}
					activity.add(`Embedding model changed to ${modelOf(settings)}`, {
						detail: `From ${modelOf(before)}; ${passages ? `embedding ${plural(passages, "passage")} again` : "nothing to embed yet"}`,
						tone: "info",
					});
				}
				embedder = makeEmbedder(ctx);
				void refresh(ctx);
			}
		},
		services: {
			retrieval: {
				methods: {
					/** `{ items: [{ id, title?, text }] }`: adds or replaces them; returns how many changed. */
					upsert: (params, { caller }, ctx) => {
						const list = items(params);
						const index = indexOf(caller, ctx);
						const wasEmpty = index.counts(embedder.model).items === 0;
						const { added, updated } = index.upsert(list);
						const changed = added + updated;
						if (changed) {
							activity.synced(basename(fileOf(caller)), caller, { added, updated, removed: 0 }, wasEmpty);
							if (status.state === "ready") void embedPending(ctx);
						}
						ctx.invalidate();
						return { changed };
					},
					/** `{ ids: [...] }` */
					remove: (params, { caller }, ctx) => {
						const ids = object(params).ids;
						if (!Array.isArray(ids) || ids.length > 1000 || ids.some((x) => typeof x !== "string")) throw new InvalidInput("ids must be a list of at most 1000 ids");
						const removed = indexOf(caller, ctx).remove(ids as string[]);
						if (removed) activity.synced(basename(fileOf(caller)), caller, { added: 0, updated: 0, removed }, false);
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
						forget(caller, "caller");
						ctx.invalidate();
						return {};
					},
				},
				forget: (caller, ctx) => {
					forget(caller, "person");
					ctx.invalidate();
				},
			},
		},
	};
}
