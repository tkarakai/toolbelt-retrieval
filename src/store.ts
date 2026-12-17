// One caller's index: a SQLite file with its items, their chunks (FTS5 for words) and one vector per
// chunk per embedding model. Vectors are scanned in memory: a few ms for 10k chunks.
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";

/** What a caller indexes: its own id for the row, a title and the text to find it by. */
export type Item = { id: string; title?: string; text: string };

export const LIMITS = { items: 200, id: 256, title: 500, text: 64 * 1024, chunk: 800, chunksPerItem: 64, query: 1000, results: 50 };

/** Splits text into chunks of about `LIMITS.chunk` characters, at paragraph, then sentence, then word ends. */
export function chunks(text: string): string[] {
	const out: string[] = [];
	let current = "";
	const push = () => {
		if (current.trim()) out.push(current.trim());
		current = "";
	};
	for (const piece of text.split(/(?<=\n\n)|(?<=[.!?…]\s)/u)) {
		if (current.length + piece.length > LIMITS.chunk) push();
		if (piece.length > LIMITS.chunk) {
			for (const word of piece.split(/(?<=\s)/u))
				// A "word" longer than a chunk (a URL, a hash) is cut.
				for (let at = 0; at < word.length; at += LIMITS.chunk) {
					const part = word.slice(at, at + LIMITS.chunk);
					if (current.length + part.length > LIMITS.chunk) push();
					current += part;
				}
		} else current += piece;
	}
	push();
	return out.slice(0, LIMITS.chunksPerItem);
}

type ChunkRow = { rowid: number; item: string; title: string; text: string };

export class Index {
	readonly db: Database;
	private cache?: { model: string; rows: { rowid: number; item: string; v: Float32Array }[] };

	constructor(readonly file: string) {
		mkdirSync(dirname(file), { recursive: true });
		this.db = new Database(file, { create: true, strict: true });
		this.db.run("pragma journal_mode = wal");
		this.db.run("create table if not exists item(id text primary key, title text not null, hash text not null, at integer not null)");
		this.db.run("create table if not exists chunk(rowid integer primary key, item text not null, ord integer not null, title text not null, text text not null)");
		this.db.run("create index if not exists chunk_item on chunk(item)");
		this.db.run("create virtual table if not exists fts using fts5(title, text, content='chunk', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2')");
		this.db.run("create table if not exists vec(chunk integer not null, model text not null, v blob not null, primary key (chunk, model))");
	}

	close() {
		this.db.close();
	}

	/** Adds or replaces items; unchanged ones (same title and text) keep their vectors. Says how many were new and how many replaced. */
	upsert(items: Item[]) {
		let added = 0;
		let updated = 0;
		const find = this.db.query<{ hash: string }, [string]>("select hash from item where id = ?");
		this.db.transaction(() => {
			for (const item of items) {
				const title = item.title ?? "";
				const hash = Bun.hash(`${title}\n${item.text}`).toString(16);
				const before = find.get(item.id);
				if (before?.hash === hash) continue;
				if (before) (this.drop(item.id), updated++);
				else added++;
				this.db.run("insert into item values (?, ?, ?, ?)", [item.id, title, hash, Date.now()]);
				chunks(item.text || title).forEach((text, ord) => {
					const { lastInsertRowid } = this.db.run("insert into chunk(item, ord, title, text) values (?, ?, ?, ?)", [item.id, ord, title, text]);
					this.db.run("insert into fts(rowid, title, text) values (?, ?, ?)", [lastInsertRowid, title, text]);
				});
			}
		})();
		if (added + updated) this.cache = undefined;
		return { added, updated };
	}

	remove(ids: string[]) {
		let removed = 0;
		this.db.transaction(() => {
			for (const id of ids) removed += this.drop(id);
		})();
		if (removed) this.cache = undefined;
		return removed;
	}

	private drop(id: string) {
		const rows = this.db.query<ChunkRow, [string]>("select rowid, item, title, text from chunk where item = ?").all(id);
		for (const r of rows) {
			this.db.run("insert into fts(fts, rowid, title, text) values ('delete', ?, ?, ?)", [r.rowid, r.title, r.text]);
			this.db.run("delete from vec where chunk = ?", [r.rowid]);
		}
		this.db.run("delete from chunk where item = ?", [id]);
		return this.db.run("delete from item where id = ?", [id]).changes;
	}

	/** Chunks with no vector from `model` yet, oldest first. */
	pending(model: string, limit: number) {
		return this.db
			.query<{ rowid: number; text: string }, [string, number]>("select rowid, text from chunk where rowid not in (select chunk from vec where model = ?) order by rowid limit ?")
			.all(model, limit);
	}

	setVectors(model: string, vectors: { chunk: number; v: Float32Array }[]) {
		const insert = this.db.query("insert or replace into vec values (?, ?, ?)");
		this.db.transaction(() => {
			for (const { chunk, v } of vectors) insert.run(chunk, model, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
		})();
		this.cache = undefined;
	}

	/** Vectors of any other model go once the new one has started to replace them. */
	dropOtherModels(model: string) {
		if (this.db.run("delete from vec where model != ?", [model]).changes) this.cache = undefined;
	}

	counts(model: string) {
		const one = (sql: string, ...args: string[]) => (this.db.query(sql).get(...args) as { n: number }).n;
		return { items: one("select count(*) n from item"), chunks: one("select count(*) n from chunk"), embedded: one("select count(*) n from vec where model = ?", model) };
	}

	vectors(model: string) {
		if (this.cache?.model !== model)
			this.cache = {
				model,
				rows: this.db
					.query<{ rowid: number; item: string; v: Uint8Array }, [string]>("select chunk.rowid, chunk.item, vec.v from vec join chunk on chunk.rowid = vec.chunk where vec.model = ?")
					.all(model)
					.map((r) => ({ rowid: r.rowid, item: r.item, v: new Float32Array(r.v.buffer.slice(r.v.byteOffset, r.v.byteOffset + r.v.byteLength)) })),
			};
		return this.cache.rows;
	}

	chunk(rowid: number) {
		return this.db.query<ChunkRow, [number]>("select rowid, item, title, text from chunk where rowid = ?").get(rowid);
	}

	/** Rowids of chunks matching an FTS5 query, best first (titles weigh more). */
	words(match: string, limit = 50) {
		try {
			return this.db.query<{ rowid: number }, [string, number]>("select rowid from fts where fts match ? order by bm25(fts, 5.0, 1.0) limit ?").all(match, limit).map((r) => r.rowid);
		} catch {
			return [];
		}
	}

	/** Items whose id or title is exactly this (case and spacing aside). */
	exact(value: string) {
		return this.db
			.query<{ id: string }, [string, string]>("select id from item where id = ? or lower(trim(title)) = ?")
			.all(value, value.toLowerCase().replace(/\s+/g, " ").trim())
			.map((r) => r.id);
	}

	/** Removes the file and its WAL (the caller went). */
	static delete(file: string) {
		for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
	}
}
