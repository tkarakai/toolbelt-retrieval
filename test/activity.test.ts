// What Retrieval shows and logs about what it does: the activity record (kept, bounded, bursts
// added together), and the screen's Indexes and Activity over the SDK's fake host.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHost } from "@toolbelt/sdk/testing";
import { retrieval } from "../src/plugin";
import { Activity, changesText, KEEP, shortReason, SYNC_WINDOW_MS } from "../src/activity";
import { FakeEmbedder } from "../src/embedder";
import { OMLX_API_KEY } from "../src/settings";

const ONTRACK = { plugin: "ontrack", name: "OnTrack", repo: "tkarakai/toolbelt-ontrack" };
const NOTES = { plugin: "notes", name: "Notes", repo: "someone/notes" };
const SECRET_WORDS = "zebra-quartz";
const items = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: String(from + i), title: `Task ${from + i}`, text: `Task ${from + i} is about ${SECRET_WORDS} number ${from + i}.` }));

type Host = ReturnType<typeof fakeHost>;
let data: string;
let host: Host | undefined;
let logged: string[];
let keychain: Record<string, string>;
let stopKeychain = () => {};
beforeEach(() => {
	data = mkdtempSync(join(tmpdir(), "retrieval-activity-"));
	process.env.TOOLBELT_DATA_DIR = data;
	logged = [];
	keychain = {};
});
afterEach(() => {
	stopKeychain();
	host?.close();
});

/** Answers the plugin's secret reads from `keychain`, as ToolBelt does (the fake host doesn't). */
function answerSecrets(h: Host) {
	let seen = 0;
	const timer = setInterval(() => {
		for (; seen < h.messages.length; seen++) {
			const m = h.messages[seen]!;
			if (m.type === "secret" && m.op === "get") h.send({ type: "secret", requestId: m.requestId, ok: true, value: keychain[m.name] ?? null });
		}
	}, 2);
	return () => clearInterval(timer);
}

async function start(sandbox = true, now?: () => number) {
	stopKeychain();
	host = fakeHost(retrieval({ log: (line) => logged.push(line), now }), { sandbox });
	stopKeychain = answerSecrets(host);
	await host.hello();
	return host;
}
const ok = <T,>(answer: { ok: boolean; data?: unknown; error?: unknown }) => {
	if (!answer.ok) throw new Error(JSON.stringify(answer));
	return answer.data as T;
};
const until = async (what: () => boolean, ms = 2000) => {
	for (const end = Date.now() + ms; !what(); await Bun.sleep(5)) if (Date.now() > end) throw new Error("timed out");
};

type AnyNode = { type: string; id?: string; children?: AnyNode[]; [k: string]: unknown };
function find(node: AnyNode, test: (n: AnyNode) => boolean): AnyNode | undefined {
	if (test(node)) return node;
	for (const child of node.children ?? []) {
		const found = find(child, test);
		if (found) return found;
	}
}
/** The screen as the person has it: the Indexes rows' cells and the Activity entries, each as "title — detail" (as the log has it). */
async function screen(h: Host) {
	await h.open("screen:main");
	const tree = h.tree("screen:main") as AnyNode;
	const table = find(tree, (n) => n.type === "table" && n.id === "indexes") as unknown as { rows: { id: string; cells: Record<string, unknown> }[] } | undefined;
	const list = find(tree, (n) => n.type === "list" && n.id === "activity") as unknown as { items: { title: string; subtitle?: string; metaAt: number; dot: string }[] };
	return { tree, rows: table?.rows ?? [], activity: list.items.map((i) => ({ ...i, line: i.subtitle ? `${i.title} — ${i.subtitle}` : i.title })) };
}

describe("activity record", () => {
	test("keeps the newest entries, bounded, across restarts", () => {
		const file = join(data, "activity", "activity.json");
		const a = new Activity(file, (l) => logged.push(l));
		for (let i = 1; i <= KEEP + 10; i++) a.add(`event ${i}`);
		expect(a.entries).toHaveLength(KEEP);
		expect(a.entries[0]!.text).toBe(`event ${KEEP + 10}`);
		expect(a.entries.at(-1)!.text).toBe("event 11");
		expect(logged).toHaveLength(KEEP + 10);
		// Read again, as after a restart: the same entries, and new ones keep counting.
		const b = new Activity(file, () => {});
		expect(b.entries.map((e) => e.text)).toEqual(a.entries.map((e) => e.text));
		b.add("after a restart");
		expect(b.entries[0]!.id).toBe(KEEP + 11);
		// A file that doesn't read as a record starts over.
		writeFileSync(file, "{ not json");
		expect(new Activity(file, () => {}).entries).toEqual([]);
	});

	test("adds a caller's calls within a minute into one entry, and starts another after", () => {
		let now = 1_000_000;
		const a = new Activity(join(data, "a.json"), (l) => logged.push(l), () => now);
		a.synced("ontrack-1", ONTRACK, { added: 94, updated: 0, removed: 0 }, true);
		now += 5_000;
		a.synced("ontrack-1", ONTRACK, { added: 6, updated: 0, removed: 0 }, false);
		expect(a.entries.map((e) => e.text)).toEqual(["OnTrack: first sync, 100 items"]);
		expect(a.entries[0]!.at).toBe(now);
		// Another caller's calls are entries of their own and don't break OnTrack's burst.
		a.synced("notes-1", NOTES, { added: 2, updated: 0, removed: 0 }, true);
		now += 10_000;
		a.synced("ontrack-1", ONTRACK, { added: 0, updated: 3, removed: 0 }, false);
		a.synced("ontrack-1", ONTRACK, { added: 0, updated: 0, removed: 1 }, false);
		expect(a.entries.map((e) => e.text)).toEqual(["OnTrack: first sync, 100 items, 3 updated, 1 removed", "Notes: first sync, 2 items"]);
		// A minute after the burst began, the next call starts a new entry.
		now += SYNC_WINDOW_MS;
		a.synced("ontrack-1", ONTRACK, { added: 0, updated: 3, removed: 0 }, false);
		now += 1_000;
		a.synced("ontrack-1", ONTRACK, { added: 0, updated: 0, removed: 1 }, false);
		expect(a.entries[0]!.text).toBe("OnTrack: 3 items updated, 1 removed");
		expect(a.entries).toHaveLength(3);
		// Something else about OnTrack in between starts a new one too.
		a.add("Deleted OnTrack's index (100 items)", { detail: "At your request in ToolBelt", key: "ontrack-1" });
		a.forgot("ontrack-1");
		a.synced("ontrack-1", ONTRACK, { added: 1, updated: 0, removed: 0 }, true);
		expect(a.entries[0]!.text).toBe("OnTrack: first sync, 1 item");
		// The log has every call.
		expect(logged).toContain("OnTrack: 3 items updated");
		expect(a.known["ontrack-1"]).toMatchObject({ name: "OnTrack", updated: now, synced: true });
	});

	test("records how searches answer only when it changes", () => {
		const a = new Activity(join(data, "a.json"), () => {});
		expect(a.mode({ mode: "meaning", model: "m" }, "by meaning")).toBe(true);
		expect(a.mode({ mode: "meaning", model: "m" }, "by meaning")).toBe(false);
		expect(a.mode({ mode: "words", reason: "x" }, "by words: x")).toBe(true);
		expect(a.mode({ mode: "words", reason: "x" }, "by words: x")).toBe(false);
		expect(new Activity(join(data, "a.json"), () => {}).mode({ mode: "words", reason: "x" }, "by words: x")).toBe(false);
		expect(a.entries.map((e) => e.text)).toEqual(["by words: x", "by meaning"]);
	});

	test("words counts and reasons as people read them", () => {
		expect(changesText({ added: 1, updated: 0, removed: 0 })).toBe("1 item added");
		expect(changesText({ added: 0, updated: 3, removed: 1 })).toBe("3 items updated, 1 removed");
		expect(changesText({ added: 2, updated: 1, removed: 0, first: true })).toBe("first sync, 2 items, 1 updated");
		expect(shortReason("oMLX refused the API key: enter the key oMLX shows under Embeddings in Retrieval's settings")).toBe("oMLX refused the API key");
		expect(shortReason("Can't reach oMLX at http://127.0.0.1:8000 (Unable to connect)")).toBe("oMLX isn't reachable");
		expect(shortReason("oMLX doesn't have nomic: install it in oMLX, or pick one it has")).toBe("oMLX doesn't have the model");
	});
});

describe("screen and log", () => {
	test("shows each index's items, when it changed and that it finds by meaning; keeps it after a restart", async () => {
		const h = await start();
		ok(await h.call("retrieval", "upsert", { items: items(5) }, { caller: ONTRACK }));
		await Bun.sleep(30);
		// A later edit and a removal: one entry, and their embedding only in the log.
		ok(await h.call("retrieval", "upsert", { items: [{ ...items(1)[0]!, text: "Changed" }] }, { caller: ONTRACK }));
		ok(await h.call("retrieval", "remove", { ids: ["4"] }, { caller: ONTRACK }));
		await Bun.sleep(30);
		const s = await screen(h);
		expect(s.rows).toEqual([{ id: "ontrack", cells: { plugin: "OnTrack", items: 4, embedded: "100%", updated: { text: "", at: expect.any(Number) } } }]);
		expect(s.activity.map((i) => i.line)).toEqual([
			"OnTrack: 1 item updated, 1 removed",
			"OnTrack: embedding finished — 5 passages with fake:embeddinggemma-2-8bit",
			"OnTrack: first sync, 5 items",
			"Searches find by meaning — With fake:embeddinggemma-2-8bit",
		]);
		expect(s.activity[0]!.metaAt).toBeGreaterThan(Date.now() - 5000);
		expect(logged).toContain("OnTrack: embedding finished — 1 passage with fake:embeddinggemma-2-8bit");
		expect(h.rejected).toEqual([]);
		expect(h.invalid).toEqual([]);

		// After a restart the index is there before OnTrack calls, and finding as before adds no entry.
		h.close();
		const again = await start();
		await Bun.sleep(30);
		const after = await screen(again);
		expect(after.rows).toMatchObject([{ id: "ontrack", cells: { plugin: "OnTrack", items: 4, embedded: "100%", updated: { at: s.rows[0]!.cells.updated && (s.rows[0]!.cells.updated as { at: number }).at } } }]);
		expect(after.activity.map((i) => i.line)).toEqual(s.activity.map((i) => i.line));
		expect(logged.at(-1)).toBe("Searches find by meaning — With fake:embeddinggemma-2-8bit");
	});

	test("says who asked for an index to be deleted", async () => {
		const h = await start();
		ok(await h.call("retrieval", "upsert", { items: items(3) }, { caller: ONTRACK }));
		ok(await h.call("retrieval", "upsert", { items: items(2) }, { caller: NOTES }));
		expect(await h.forget("retrieval", ONTRACK)).toEqual({ ok: true });
		ok(await h.call("retrieval", "clear", undefined, { caller: NOTES }));
		// Nothing kept for a caller: only the log says so.
		expect(await h.forget("retrieval", { plugin: "other", name: "Other", repo: "x/other" })).toEqual({ ok: true });
		const s = await screen(h);
		expect(s.rows).toEqual([]);
		expect(s.activity.slice(0, 2).map((i) => i.line)).toEqual(["Deleted Notes' index (2 items) — At Notes' request", "Deleted OnTrack's index (3 items) — At your request in ToolBelt"]);
		expect(logged).toContain("Other: no index to delete");
		expect(s.activity.map((i) => i.line)).not.toContain("Other: no index to delete");
		// A first sync again after the delete.
		ok(await h.call("retrieval", "upsert", { items: items(1) }, { caller: ONTRACK }));
		await Bun.sleep(30);
		expect((await screen(h)).activity.slice(0, 2).map((i) => i.line)).toEqual(["OnTrack: embedding finished — 1 passage with fake:embeddinggemma-2-8bit", "OnTrack: first sync, 1 item"]);
	});

	test("shows embedding's progress, where it stopped and why, and when it goes on", async () => {
		// oMLX as far as this plugin can tell: it wants a key, and holds each batch of passages until let go.
		let refuse = false;
		const held: (() => void)[] = [];
		let hold = true;
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				if (refuse || request.headers.get("authorization") !== "Bearer sesame") return new Response("no", { status: 401 });
				if (new URL(request.url).pathname === "/v1/models") return Response.json({ data: [{ id: "embeddinggemma-2-8bit" }] });
				const { input } = (await request.json()) as { input: string[] };
				if (hold && input.length > 1) await new Promise<void>((resolve) => held.push(resolve));
				if (refuse) return new Response("no", { status: 401 });
				const vectors = await new FakeEmbedder().embed(input);
				return Response.json({ data: vectors.map((v, index) => ({ index, embedding: [...v] })) });
			},
		});
		try {
			keychain[OMLX_API_KEY] = "sesame";
			writeFileSync(join(data, "settings.json"), JSON.stringify({ endpoint: `http://127.0.0.1:${server.port}`, model: "" }));
			const h = await start(false);
			await until(() => logged.includes("Searches find by meaning — With embeddinggemma-2-8bit"));
			ok(await h.call("retrieval", "upsert", { items: items(80) }, { caller: ONTRACK }));
			await until(() => held.length === 1);
			expect((await screen(h)).rows[0]!.cells.embedded).toEqual({ text: "Embedding 0 of 80" });
			held.shift()!();
			await until(() => held.length === 1);
			expect((await screen(h)).rows[0]!.cells.embedded).toEqual({ text: "Embedding 32 of 80" });

			// oMLX stops taking the key mid-way.
			refuse = true;
			held.shift()!();
			await until(() => logged.some((l) => l.startsWith("Embedding stopped")));
			let s = await screen(h);
			expect(s.rows[0]!.cells.embedded).toEqual({ text: "Stopped at 32 of 80", tone: "warning", sub: "oMLX refused the API key" });
			expect(s.activity[0]).toMatchObject({
				title: "Embedding stopped: searches find by words only",
				subtitle: expect.stringMatching(/^oMLX refused the API key.*\(48 passages to go\)$/),
				dot: "warning",
			});

			// The person saves the key again: it goes on, and the screen says it finished what stopped.
			refuse = false;
			hold = false;
			await h.event("screen:main", "field", { form: "settings", field: "key", secret: OMLX_API_KEY, value: true });
			await until(() => logged.some((l) => l.startsWith("OnTrack: embedding finished")));
			s = await screen(h);
			expect(s.rows[0]!.cells.embedded).toBe("100%");
			expect(s.activity.slice(0, 4).map((i) => i.line)).toEqual([
				"OnTrack: embedding finished — 48 passages with embeddinggemma-2-8bit",
				"Searches find by meaning — With embeddinggemma-2-8bit",
				"oMLX API key saved in the Keychain",
				expect.stringMatching(/^Embedding stopped/),
			]);

			// A new model: everything is embedded again, and the screen says so.
			await h.event("screen:main", "field", { form: "settings", field: "model", value: "other-model" });
			await until(() => logged.some((l) => l.includes("oMLX doesn't have other-model")));
			s = await screen(h);
			expect(s.activity.slice(0, 2).map((i) => i.line)).toEqual([
				"Embedding stopped: searches find by words only — oMLX doesn't have other-model: install it in oMLX, or pick one it has (80 passages to go)",
				"Embedding model changed to other-model — From embeddinggemma-2-8bit; embedding 80 passages again",
			]);
			expect(s.rows[0]!.cells.embedded).toEqual({ text: "Stopped at 0 of 80", tone: "warning", sub: "oMLX doesn't have the model" });

			// Never an item's text, a query or the key, on the screen or in the log.
			ok(await h.call("retrieval", "search", { query: "secret question" }, { caller: ONTRACK }));
			const everything = [...logged, readFileSync(join(data, "activity", "activity.json"), "utf8"), JSON.stringify(s.tree)].join("\n");
			for (const word of [SECRET_WORDS, "secret question", "sesame"]) expect(everything).not.toContain(word);
			expect(h.rejected).toEqual([]);
		} finally {
			server.stop(true);
		}
	});
});
