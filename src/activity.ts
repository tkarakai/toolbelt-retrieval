// What Retrieval did, for the person: the last `KEEP` events, newest first, kept in
// `activity/activity.json` across restarts, and each also written to the plugin's log (stderr,
// which ToolBelt keeps per plugin). It also remembers each caller whose index it has (its name and
// when its items last changed), so the Indexes table is there again after a restart.
//
// Entries name plugins, counts, the model and why embedding stopped: never an item's text, a
// query or the API key.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ServiceCaller } from "@toolbelt/sdk";

/** How many entries are kept. */
export const KEEP = 50;
/** A caller's changes within this long of its sync entry's first one are added to that entry. */
export const SYNC_WINDOW_MS = 60_000;

export type Tone = "success" | "warning" | "danger" | "info";
/** What changed in one sync, or over several calls added together. */
export type Changes = { added: number; updated: number; removed: number };
export type Entry = {
	id: number;
	/** When it happened; for a sync, its latest call. */
	at: number;
	/** What happened, short enough for one line. */
	text: string;
	/** More about it, on a second line: why, how many, with what. */
	detail?: string;
	tone?: Tone;
	/** The caller's index it is about (its file name), if any. */
	key?: string;
	/** A sync's counts, so later calls in its burst add to them. */
	sync?: Changes & { first: boolean; name: string; since: number };
};
/** A caller with an index here: who it is and when its items last changed. */
export type Known = ServiceCaller & { updated?: number; synced?: boolean };
/** How searches answered when last recorded: by meaning with a model, or by words and why. */
type Mode = { mode: "meaning"; model: string } | { mode: "words"; reason: string };

type Saved = { next: number; entries: Entry[]; known: Record<string, Known>; mode?: Mode };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A sync's counts as people read them: "first sync, 94 items", "3 items updated, 1 removed". */
export function changesText(c: Changes & { first?: boolean }) {
	if (c.first) return [`first sync, ${plural(c.added, "item")}`, c.updated && `${c.updated} updated`, c.removed && `${c.removed} removed`].filter(Boolean).join(", ");
	const parts = (
		[
			["added", c.added],
			["updated", c.updated],
			["removed", c.removed],
		] as const
	).filter(([, n]) => n);
	return parts.map(([what, n], i) => (i ? `${n} ${what}` : `${plural(n, "item")} ${what}`)).join(", ");
}

/** Why embedding stopped, in a few words for a table cell: the full reason is on the screen above it. */
export function shortReason(reason: string) {
	if (/refused the API key/i.test(reason)) return "oMLX refused the API key";
	if (/can't reach oMLX/i.test(reason)) return "oMLX isn't reachable";
	if (/doesn't have/i.test(reason)) return "oMLX doesn't have the model";
	if (/in time/i.test(reason)) return "oMLX didn't answer in time";
	return reason.length > 60 ? `${reason.slice(0, 57).replace(/\s+\S*$/, "")}…` : reason;
}

export class Activity {
	private saved: Saved;

	constructor(
		readonly file: string,
		/** Writes a line to the plugin's log. */
		private readonly log: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
		private readonly now: () => number = Date.now,
	) {
		this.saved = load(file);
	}

	get entries(): readonly Entry[] {
		return this.saved.entries;
	}
	get known(): Readonly<Record<string, Known>> {
		return this.saved.known;
	}

	/** Records an event: the newest entry, and a line in the log. */
	add(text: string, options: { detail?: string; tone?: Tone; key?: string } = {}) {
		this.note(text, options.detail);
		this.push({ id: this.saved.next++, at: this.now(), text, ...options });
	}

	/** A line in the log only: what is too small or too frequent for the screen. */
	note(text: string, detail?: string) {
		this.log(detail ? `${text} — ${detail}` : text);
	}

	/**
	 * A caller's upsert or remove changed something. Its first sync, and its later ones, become one
	 * entry per burst: changes within `SYNC_WINDOW_MS` of the entry's first call are added to it, as
	 * long as nothing else about that caller came in between. `wasEmpty`: the index had no items
	 * before this call, so items added to one never synced before are its first sync.
	 */
	synced(key: string, caller: ServiceCaller, changes: Changes, wasEmpty: boolean) {
		const now = this.now();
		const first = !this.saved.known[key]?.synced && wasEmpty && changes.added > 0;
		this.saved.known[key] = { plugin: caller.plugin, name: caller.name, repo: caller.repo, updated: now, synced: true };
		this.log(`${caller.name}: ${changesText({ ...changes, first })}`);
		const latest = this.saved.entries.find((e) => e.key === key);
		if (latest?.sync && now - latest.sync.since < SYNC_WINDOW_MS) {
			const sync = { ...latest.sync, added: latest.sync.added + changes.added, updated: latest.sync.updated + changes.updated, removed: latest.sync.removed + changes.removed };
			this.saved.entries = this.saved.entries.filter((e) => e !== latest);
			this.push({ ...latest, at: now, text: `${caller.name}: ${changesText(sync)}`, sync });
			return;
		}
		const sync = { ...changes, first, name: caller.name, since: now };
		this.push({ id: this.saved.next++, at: now, text: `${caller.name}: ${changesText(sync)}`, key, sync });
	}

	/** A caller's index opened: remembers who it is (its name may have changed), without saying it changed. */
	opened(key: string, caller: ServiceCaller) {
		const known = this.saved.known[key];
		if (known && known.name === caller.name && known.plugin === caller.plugin && known.repo === caller.repo) return;
		this.saved.known[key] = { ...known, plugin: caller.plugin, name: caller.name, repo: caller.repo };
		this.save();
	}

	/** A caller's index was deleted: it's no longer known. */
	forgot(key: string) {
		delete this.saved.known[key];
		this.save();
	}

	/**
	 * How searches answer changed, or was first found out: an entry when it differs from the last
	 * recorded one (so a restart that finds things as they were adds none, and a retry that fails for
	 * the same reason adds none). Says whether it recorded one.
	 */
	mode(next: Mode, text: string, options: { detail?: string; tone?: Tone } = {}) {
		const last = this.saved.mode;
		if (last && last.mode === next.mode && (next.mode === "meaning" ? next.model === (last as typeof next).model : next.reason === (last as typeof next).reason)) return false;
		this.saved.mode = next;
		this.add(text, options);
		return true;
	}

	private push(entry: Entry) {
		this.saved.entries = [entry, ...this.saved.entries].slice(0, KEEP);
		this.save();
	}

	/** Written whole, then renamed over the old file. A failed write costs only the record, never the call that made it. */
	private save() {
		try {
			mkdirSync(dirname(this.file), { recursive: true });
			writeFileSync(`${this.file}.tmp`, JSON.stringify(this.saved) + "\n");
			renameSync(`${this.file}.tmp`, this.file);
		} catch (e) {
			this.log(`Can't keep the activity in ${this.file}: ${(e as Error).message}`);
		}
	}
}

/** What was saved, or nothing yet; a file that doesn't read as this starts over. */
function load(file: string): Saved {
	try {
		const s = JSON.parse(readFileSync(file, "utf8")) as Partial<Saved>;
		const entries = Array.isArray(s.entries) ? s.entries.filter((e): e is Entry => !!e && typeof e.text === "string" && typeof e.at === "number" && typeof e.id === "number").slice(0, KEEP) : [];
		const known: Record<string, Known> = {};
		for (const [key, k] of Object.entries(s.known && typeof s.known === "object" ? s.known : {}))
			if (k && typeof k.plugin === "string" && typeof k.name === "string" && typeof k.repo === "string") known[key] = k;
		const next = Math.max(typeof s.next === "number" ? s.next : 1, ...entries.map((e) => e.id + 1));
		const mode = s.mode && (s.mode.mode === "meaning" || s.mode.mode === "words") ? s.mode : undefined;
		return { next, entries, known, mode };
	} catch {
		return { next: 1, entries: [], known: {} };
	}
}
