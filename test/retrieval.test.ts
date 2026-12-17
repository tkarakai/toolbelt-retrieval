// The `retrieval` service over the SDK's fake host, in sandbox mode (the fake embedder, no network),
// plus a live check against oMLX when RETRIEVAL_TEST_OMLX=1.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fakeHost } from "@toolbelt/sdk/testing";
import { retrieval } from "../src/plugin";
import { chunks, Index, LIMITS } from "../src/store";
import { rank } from "../src/rank";
import { FakeEmbedder, OmlxEmbedder, prompt } from "../src/embedder";
import { OMLX_API_KEY } from "../src/settings";
import { DOCS, QUERIES, score } from "./fixtures/golden";

const ONTRACK = { plugin: "ontrack", name: "OnTrack", repo: "tkarakai/toolbelt-ontrack" };
const NOTES = { plugin: "notes", name: "Notes", repo: "someone/notes" };
const tasks = DOCS.map((text, i) => ({ id: String(100 + i), title: text.split(/[.;:]/)[0]!, text }));

type Host = ReturnType<typeof fakeHost>;
let data: string;
let host: Host | undefined;
/** The fake Keychain: what ToolBelt keeps for the plugin, by secret name. */
let keychain: Record<string, string>;
let stopKeychain = () => {};
beforeEach(() => {
	data = mkdtempSync(join(tmpdir(), "retrieval-"));
	process.env.TOOLBELT_DATA_DIR = data;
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

async function start(sandbox = true) {
	stopKeychain();
	host = fakeHost(retrieval({ log: () => {} }), { sandbox });
	stopKeychain = answerSecrets(host);
	await host.hello();
	return host;
}
const ok = <T,>(answer: { ok: boolean; data?: unknown; error?: unknown }) => {
	if (!answer.ok) throw new Error(JSON.stringify(answer));
	return answer.data as T;
};
type Search = { mode: string; reason?: string; hits: { id: string; title: string; passage: string; why: string[]; score: number }[] };

describe("service", () => {
	test("indexes a caller's items and finds them by number, phrase, words and meaning", async () => {
		const h = await start();
		expect(ok<{ changed: number }>(await h.call("retrieval", "upsert", { items: tasks }, { caller: ONTRACK })).changed).toBe(tasks.length);
		// Unchanged items aren't indexed again.
		expect(ok<{ changed: number }>(await h.call("retrieval", "upsert", { items: tasks.slice(0, 3) }, { caller: ONTRACK })).changed).toBe(0);
		await Bun.sleep(50); // embeddings run in the background
		const search = async (query: string) => ok<Search>(await h.call("retrieval", "search", { query, limit: 3 }, { caller: ONTRACK }));
		// An exact number first.
		expect((await search("#113")).hits[0]).toMatchObject({ id: "113", why: expect.arrayContaining(["id"]), score: 1 });
		expect((await search("what about 105")).hits[0]!.id).toBe("105");
		// A quoted phrase.
		expect((await search('"car service"')).hits[0]).toMatchObject({ id: "106", why: expect.arrayContaining(["phrase"]) });
		// Every content word must match for a word match: "venue deposit" finds the wedding task…
		const venue = await search("the venue deposit");
		expect(venue.mode).toBe("meaning");
		expect(venue.hits[0]).toMatchObject({ id: "100", why: expect.arrayContaining(["words"]) });
		expect(venue.hits[0]!.passage).toContain("venue deposit");
		// …and one shared common word doesn't make a word match.
		expect((await search("deposit the smoke")).hits.filter((x) => x.why.includes("words"))).toEqual([]);
		// Status per caller.
		expect(ok(await h.call("retrieval", "status", undefined, { caller: ONTRACK }))).toMatchObject({ state: "ready", items: tasks.length, embedded: expect.any(Number) });
		const st = ok<{ chunks: number; embedded: number }>(await h.call("retrieval", "status", undefined, { caller: ONTRACK }));
		expect(st.embedded).toBe(st.chunks);
	});

	test("embeds items that arrive after the first check, and ones added while it embeds", async () => {
		const h = await start();
		await Bun.sleep(20); // the first check finds no index to embed
		ok(await h.call("retrieval", "upsert", { items: tasks.slice(0, 5) }, { caller: ONTRACK }));
		ok(await h.call("retrieval", "upsert", { items: [{ id: "1", text: "Milk prices note" }] }, { caller: NOTES }));
		ok(await h.call("retrieval", "upsert", { items: tasks.slice(5) }, { caller: ONTRACK }));
		await Bun.sleep(50);
		for (const caller of [ONTRACK, NOTES]) {
			const st = ok<{ chunks: number; embedded: number }>(await h.call("retrieval", "status", undefined, { caller }));
			expect(st.chunks).toBeGreaterThan(0);
			expect(st.embedded).toBe(st.chunks);
		}
		expect(ok<Search>(await h.call("retrieval", "search", { query: "milk" }, { caller: NOTES })).mode).toBe("meaning");
	});

	test("keeps each caller's items apart, and forgets a caller", async () => {
		const h = await start();
		ok(await h.call("retrieval", "upsert", { items: [{ id: "1", text: "Buy milk" }] }, { caller: ONTRACK }));
		ok(await h.call("retrieval", "upsert", { items: [{ id: "1", text: "Milk prices note" }] }, { caller: NOTES }));
		expect(ok<Search>(await h.call("retrieval", "search", { query: "milk" }, { caller: NOTES })).hits.map((x) => x.passage)).toEqual(["Milk prices note"]);
		// The same plugin id from another publisher has its own index.
		expect(ok<Search>(await h.call("retrieval", "search", { query: "milk" }, { caller: { ...ONTRACK, repo: "other/ontrack" } })).hits).toEqual([]);
		expect(readdirSync(join(data, "index")).filter((f) => f.endsWith(".sqlite"))).toHaveLength(3);
		expect(await h.forget("retrieval", ONTRACK)).toEqual({ ok: true });
		expect(ok<Search>(await h.call("retrieval", "search", { query: "milk" }, { caller: ONTRACK })).hits).toEqual([]);
		expect(ok<Search>(await h.call("retrieval", "search", { query: "milk" }, { caller: NOTES })).hits).toHaveLength(1);
	});

	test("removes items, and refuses params that don't fit", async () => {
		const h = await start();
		ok(await h.call("retrieval", "upsert", { items: [{ id: "1", text: "Buy milk" }, { id: "2", text: "Buy bread" }] }, { caller: ONTRACK }));
		expect(ok(await h.call("retrieval", "remove", { ids: ["1", "9"] }, { caller: ONTRACK }))).toEqual({ removed: 1 });
		expect(ok<Search>(await h.call("retrieval", "search", { query: "buy" }, { caller: ONTRACK })).hits.map((x) => x.id)).toEqual(["2"]);
		expect(await h.call("retrieval", "upsert", { items: "nope" }, { caller: ONTRACK })).toMatchObject({ ok: false, error: { code: "invalid" } });
		expect(await h.call("retrieval", "upsert", { items: [{ id: "", text: "x" }] }, { caller: ONTRACK })).toMatchObject({ ok: false, error: { code: "invalid" } });
		expect(await h.call("retrieval", "search", { query: "x", limit: 500 }, { caller: ONTRACK })).toMatchObject({ ok: false, error: { code: "invalid" } });
		expect(await h.call("retrieval", "nope", {}, { caller: ONTRACK })).toMatchObject({ ok: false, error: { code: "unknown" } });
		expect(ok<Search>(await h.call("retrieval", "search", { query: "  " }, { caller: ONTRACK })).hits).toEqual([]);
		expect(h.invalid).toEqual([]);
	});

	test("sends the API key ToolBelt keeps, and checks again when the person saves one", async () => {
		// A server that wants a key, lists the model and embeds: oMLX as far as this plugin can tell.
		const heard: string[] = [];
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				heard.push(request.headers.get("authorization") ?? "");
				if (request.headers.get("authorization") !== "Bearer sesame") return new Response("no", { status: 401 });
				if (new URL(request.url).pathname === "/v1/models") return Response.json({ data: [{ id: "embeddinggemma-2-8bit" }] });
				const { input } = (await request.json()) as { input: string[] };
				const vectors = await new FakeEmbedder().embed(input);
				return Response.json({ data: vectors.map((v, index) => ({ index, embedding: [...v] })) });
			},
		});
		try {
			writeFileSync(join(data, "settings.json"), JSON.stringify({ endpoint: `http://127.0.0.1:${server.port}/`, model: "" }));
			const h = await start(false);
			ok(await h.call("retrieval", "upsert", { items: tasks }, { caller: ONTRACK }));
			expect(ok(await h.call("retrieval", "status", undefined, { caller: ONTRACK }))).toMatchObject({ state: "unavailable", reason: expect.stringContaining("refused the API key") });
			expect(heard.every((a) => a === "")).toBe(true);
			// ToolBelt saved the key the person typed into the form, and says so with a field event.
			keychain[OMLX_API_KEY] = "sesame";
			await h.event("screen:main", "field", { form: "settings", field: "key", secret: OMLX_API_KEY, value: true });
			await Bun.sleep(100);
			const st = ok<{ state: string; model: string; chunks: number; embedded: number }>(await h.call("retrieval", "status", undefined, { caller: ONTRACK }));
			expect(st).toMatchObject({ state: "ready", model: "embeddinggemma-2-8bit", embedded: st.chunks });
			expect(heard.at(-1)).toBe("Bearer sesame");
			expect(ok<Search>(await h.call("retrieval", "search", { query: "venue deposit" }, { caller: ONTRACK })).mode).toBe("meaning");
		} finally {
			server.stop(true);
		}
	});

	test("keeps the address and model the person sets, empty meaning the usual ones", async () => {
		const h = await start();
		const field = (field: string, value: string) => h.event("screen:main", "field", { form: "settings", field, value });
		await field("model", "  nomic-embed  ");
		expect(JSON.parse(readFileSync(join(data, "settings.json"), "utf8"))).toEqual({ endpoint: "", model: "nomic-embed" });
		await Bun.sleep(20);
		expect(ok(await h.call("retrieval", "status", undefined, { caller: ONTRACK }))).toMatchObject({ state: "ready", model: "fake:nomic-embed" });
		await field("model", "");
		await Bun.sleep(20);
		expect(ok(await h.call("retrieval", "status", undefined, { caller: ONTRACK }))).toMatchObject({ model: "fake:embeddinggemma-2-8bit" });
		// The key field on the screen is ToolBelt's: the plugin never sees or stores its value.
		await h.open("screen:main");
		const form = JSON.stringify(h.tree("screen:main"));
		expect(form).toContain(`"secret":"${OMLX_API_KEY}"`);
		expect(readFileSync(join(data, "settings.json"), "utf8")).not.toContain("key");
	});

	test("answers by words when oMLX isn't there, and says why", async () => {
		// Outside sandbox mode, at an address nothing listens on.
		const closed = Bun.serve({ port: 0, fetch: () => new Response() });
		const port = closed.port;
		closed.stop(true);
		writeFileSync(join(data, "settings.json"), JSON.stringify({ endpoint: `http://127.0.0.1:${port}`, model: "embeddinggemma-2-8bit" }));
		const h = await start(false);
		ok(await h.call("retrieval", "upsert", { items: tasks }, { caller: ONTRACK }));
		const answer = ok<Search>(await h.call("retrieval", "search", { query: "venue deposit" }, { caller: ONTRACK, timeout: 8000 }));
		expect(answer.mode).toBe("words");
		expect(answer.reason).toContain("Can't reach oMLX");
		expect(answer.hits[0]!.id).toBe("100");
		expect(ok(await h.call("retrieval", "status", undefined, { caller: ONTRACK }))).toMatchObject({ state: "unavailable", embedded: 0 });

		// Started again with an embedder that works: what's stored is embedded once the index opens.
		h.close();
		const again = await start();
		await Bun.sleep(20);
		ok(await again.call("retrieval", "status", undefined, { caller: ONTRACK }));
		await Bun.sleep(50);
		const st = ok<{ state: string; chunks: number; embedded: number }>(await again.call("retrieval", "status", undefined, { caller: ONTRACK }));
		expect(st).toMatchObject({ state: "ready", embedded: st.chunks });
	});

	test("keeps its index and activity out of history snapshots, and its settings in them", async () => {
		const h = await start();
		expect(h.history).toEqual({ exclude: ["index", "activity"] });
	});
});

describe("index", () => {
	test("chunks long text at paragraph and sentence ends", () => {
		expect(chunks("Short.")).toEqual(["Short."]);
		const long = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} talks about something.`).join(" ");
		const parts = chunks(long);
		expect(parts.length).toBeGreaterThan(1);
		expect(parts.every((p) => p.length <= LIMITS.chunk)).toBe(true);
		expect(parts.join(" ")).toBe(long);
		expect(chunks("x".repeat(LIMITS.chunk * 3)).every((p) => p.length <= LIMITS.chunk)).toBe(true);
	});

	test("re-embeds when the model changes, keeping the old vectors until the new ones come", async () => {
		const index = new Index(join(data, "i.sqlite"));
		index.upsert(tasks.slice(0, 5));
		const a = new FakeEmbedder("a");
		const pending = index.pending("a", 100);
		index.setVectors("a", (await a.embed(pending.map((c) => c.text))).map((v, i) => ({ chunk: pending[i]!.rowid, v })));
		expect(index.counts("a").embedded).toBe(5);
		expect(index.pending("b", 100)).toHaveLength(5);
		expect(index.counts("a").embedded).toBe(5); // still there while b hasn't started
		const b = new FakeEmbedder("b");
		const next = index.pending("b", 2);
		index.setVectors("b", (await b.embed(next.map((c) => c.text))).map((v, i) => ({ chunk: next[i]!.rowid, v })));
		index.dropOtherModels("b");
		expect(index.counts("a").embedded).toBe(0);
		expect(index.counts("b").embedded).toBe(2);
		// A changed item drops its vectors.
		index.upsert([{ ...tasks[0]!, text: "Something else entirely" }]);
		expect(index.pending("b", 100).map((c) => c.text)).toContain("Something else entirely");
		index.close();
	});

	test("EmbeddingGemma gets its prompts; other models the text", () => {
		expect(prompt("embeddinggemma-2-8bit", "milk", "query")).toBe("task: search result | query: milk");
		expect(prompt("embeddinggemma-2-8bit", "milk", "document")).toBe("title: none | text: milk");
		expect(prompt("nomic-embed", "milk", "query")).toBe("milk");
	});
});

// A live check against the person's oMLX: RETRIEVAL_TEST_OMLX=1 bun test (needs embeddinggemma-2-8bit there).
describe.skipIf(process.env.RETRIEVAL_TEST_OMLX !== "1")("oMLX", () => {
	test("ranks the golden set by meaning", async () => {
		const settings = JSON.parse(readFileSync(join(homedir(), ".omlx/settings.json"), "utf8"));
		const embedder = new OmlxEmbedder("http://127.0.0.1:8000", "embeddinggemma-2-8bit", async () => settings.auth?.api_key ?? "");
		expect(await embedder.check()).toMatchObject({ state: "ready", dims: 768 });
		const index = new Index(join(data, "live.sqlite"));
		index.upsert(DOCS.map((text, i) => ({ id: String(i), text })));
		const pending = index.pending(embedder.model, 100);
		index.setVectors(embedder.model, (await embedder.embed(pending.map((c) => c.text), "document")).map((v, i) => ({ chunk: pending[i]!.rowid, v })));
		const ranks: number[][] = [];
		for (const [q] of QUERIES) {
			const [v] = await embedder.embed([q], "query");
			ranks.push(rank(index, q, v!, embedder.model, 10).map((h) => Number(h.id)));
		}
		const result = score((qi) => ranks[qi]!);
		console.log("golden set, hybrid through oMLX:", JSON.stringify(result));
		expect(result.r1).toBeGreaterThanOrEqual(0.9);
		expect(existsSync(index.file)).toBe(true);
		index.close();
	}, 60_000);
});
