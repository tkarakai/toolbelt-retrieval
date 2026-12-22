// Embeddings come from oMLX's OpenAI-compatible `/v1/embeddings`: oMLX keeps and serves the model,
// this plugin never downloads weights. Sandbox mode uses `FakeEmbedder` and reaches no network.

export type EmbedderState =
	| { state: "ready"; model: string; dims: number }
	| { state: "unavailable"; model: string; reason: string };

export interface Embedder {
	readonly model: string;
	embed(texts: string[], kind: "query" | "document"): Promise<Float32Array[]>;
	/** Whether it can embed now, and why not. */
	check(): Promise<EmbedderState>;
}

const unit = (v: ArrayLike<number>) => {
	let n = 0;
	for (let i = 0; i < v.length; i++) n += v[i]! * v[i]!;
	n = Math.sqrt(n) || 1;
	return Float32Array.from(v, (x) => x / n);
};

/** The prompts EmbeddingGemma was trained with; other models get the text as it is. */
export function prompt(model: string, text: string, kind: "query" | "document") {
	if (!/embeddinggemma/i.test(model)) return text;
	// "title: none" measured better than putting the task number there.
	return kind === "query" ? `task: search result | query: ${text}` : `title: none | text: ${text}`;
}

const BATCH = 32;

export class OmlxEmbedder implements Embedder {
	constructor(
		readonly endpoint: string,
		readonly model: string,
		/** The server's API key, "" without one. */
		private readonly key: () => Promise<string>,
		private readonly timeoutMs = 20_000,
	) {}

	private async request(path: string, init: RequestInit = {}) {
		const key = await this.key();
		const url = `${this.endpoint.replace(/\/+$/, "")}${path}`;
		let response: Response;
		try {
			response = await fetch(url, {
				...init,
				headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
				signal: AbortSignal.timeout(this.timeoutMs),
			});
		} catch (e) {
			throw new Error(`Can't reach oMLX at ${this.endpoint} (${(e as Error).message})`);
		}
		if (response.status === 401 || response.status === 403) throw new Error("oMLX refused the API key: enter the key oMLX shows under Embeddings in Retrieval's settings");
		if (!response.ok) throw new Error(`oMLX answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
		return response.json() as Promise<unknown>;
	}

	async embed(texts: string[], kind: "query" | "document") {
		const out: Float32Array[] = [];
		for (let i = 0; i < texts.length; i += BATCH) {
			const body = JSON.stringify({ model: this.model, input: texts.slice(i, i + BATCH).map((t) => prompt(this.model, t, kind)) });
			const answer = (await this.request("/v1/embeddings", { method: "POST", body })) as { data?: { embedding?: number[]; index?: number }[] };
			const data = [...(answer.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
			if (data.length !== Math.min(BATCH, texts.length - i) || data.some((d) => !Array.isArray(d.embedding)))
				throw new Error(`oMLX's answer for ${this.model} isn't embeddings`);
			for (const d of data) out.push(unit(d.embedding!));
		}
		return out;
	}

	async check(): Promise<EmbedderState> {
		try {
			const models = (await this.request("/v1/models")) as { data?: { id?: string }[] };
			if (!models.data?.some((m) => m.id === this.model))
				return { state: "unavailable", model: this.model, reason: `oMLX doesn't have ${this.model}: install it in oMLX, or pick one it has` };
			const [v] = await this.embed(["ready?"], "query");
			return { state: "ready", model: this.model, dims: v!.length };
		} catch (e) {
			return { state: "unavailable", model: this.model, reason: (e as Error).message };
		}
	}
}

/**
 * Sandbox mode and tests: words hashed into a small vector, so texts sharing words (and word
 * stems, by their first five letters) are close. Deterministic, offline, instant.
 */
export class FakeEmbedder implements Embedder {
	constructor(
		readonly model = "fake",
		private readonly dims = 256,
		public failing: string | null = null,
	) {}
	async embed(texts: string[]) {
		if (this.failing) throw new Error(this.failing);
		return texts.map((t) => {
			const v = new Float32Array(this.dims);
			for (const w of t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
				v[Number(Bun.hash(w) % BigInt(this.dims))]! += 1;
				if (w.length > 5) v[Number(Bun.hash(w.slice(0, 5)) % BigInt(this.dims))]! += 0.5;
			}
			return unit(v);
		});
	}
	async check(): Promise<EmbedderState> {
		return this.failing ? { state: "unavailable", model: this.model, reason: this.failing } : { state: "ready", model: this.model, dims: this.dims };
	}
}
