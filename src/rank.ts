// Ranking: exact numbers, quoted phrases and titles first; then words and meaning, fused by rank
// (RRF). A word match counts only when every content word of the query matches: matching any one
// word (OR) let common words drown meaning (R@1 0.92 → 0.54 on the golden set).
import type { Index } from "./store";

export type Why = "id" | "title" | "phrase" | "words" | "meaning";
export type Hit = { id: string; title: string; passage: string; why: Why[]; score: number };

const STOP = new Set(
	"a an the of for to in on my me i is it its that this these those and or with about at by from what which who whom thing things stuff don t do does did be was were are am has have had there their them they we our you your he she his her not no yes so as if then than into over under up down out off any some all one".split(" "),
);
const words = (q: string) => (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !STOP.has(w));
const quote = (w: string) => `"${w.replace(/"/g, '""')}"`;
const dot = (a: Float32Array, b: Float32Array) => {
	let s = 0;
	for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
	return s;
};
const passage = (text: string) => (text.length > 280 ? `${text.slice(0, 277).replace(/\s+\S*$/, "")}…` : text);

/** `queryVector`: the query's embedding from `model`, or null to search by words alone. */
export function rank(index: Index, query: string, queryVector: Float32Array | null, model: string, limit: number): Hit[] {
	const reasons = new Map<string, Set<Why>>();
	const best = new Map<string, number>(); // item → its best chunk for the passage
	const note = (item: string, why: Why, chunk?: number) => {
		if (!reasons.has(item)) reasons.set(item, new Set());
		reasons.get(item)!.add(why);
		if (chunk !== undefined && !best.has(item)) best.set(item, chunk);
	};
	const itemOf = (rowid: number) => index.chunk(rowid)?.item;

	// Exact: numbers (`#137`, `137`) and the whole query as an id or title, then quoted phrases.
	const exact: string[] = [];
	for (const m of query.matchAll(/#?(\d{1,9})\b/g)) for (const id of index.exact(m[1]!)) (exact.push(id), note(id, "id"));
	for (const id of index.exact(query)) (exact.push(id), note(id, "title"));
	for (const m of query.matchAll(/"([^"]+)"/g))
		for (const rowid of index.words(quote(m[1]!), 10)) {
			const id = itemOf(rowid);
			if (id) (exact.push(id), note(id, "phrase", rowid));
		}

	// Words: every content word must match (each also as a prefix, for plurals and forms).
	const content = words(query.replace(/"[^"]*"/g, " "));
	const byWords: string[] = [];
	if (content.length)
		for (const rowid of index.words(content.map((w) => `${quote(w)}*`).join(" AND "))) {
			const id = itemOf(rowid);
			if (id && !byWords.includes(id)) (byWords.push(id), note(id, "words", rowid));
		}

	// Meaning: the closest chunks, one per item.
	const byMeaning: string[] = [];
	if (queryVector)
		for (const { rowid, item } of index
			.vectors(model)
			.map((r) => ({ ...r, s: dot(r.v, queryVector) }))
			.sort((a, b) => b.s - a.s)
			.slice(0, 200)) {
			if (byMeaning.includes(item)) continue;
			byMeaning.push(item);
			if (byMeaning.length <= 3 || reasons.has(item)) note(item, "meaning", rowid);
			else best.has(item) || best.set(item, rowid);
			if (byMeaning.length >= 50) break;
		}

	const fused = new Map<string, number>();
	for (const list of [byWords, byMeaning]) list.forEach((id, r) => fused.set(id, (fused.get(id) ?? 0) + 1 / (60 + r + 1)));
	const order = [...new Set([...exact, ...[...fused].sort((a, b) => b[1] - a[1]).map(([id]) => id)])].slice(0, limit);
	return order.map((id) => {
		const chunk = index.chunk(best.get(id) ?? -1) ?? index.db.query<{ rowid: number; item: string; title: string; text: string }, [string]>("select rowid, item, title, text from chunk where item = ? order by ord limit 1").get(id);
		return {
			id,
			title: chunk?.title ?? "",
			passage: passage(chunk?.text ?? ""),
			why: [...(reasons.get(id) ?? new Set<Why>(["meaning"]))],
			// 1 for an exact match; fused ranks scaled so a first place in both lists is about 1.
			score: exact.includes(id) ? 1 : Number(((fused.get(id) ?? 0) * 30.5).toFixed(3)),
		};
	});
}
