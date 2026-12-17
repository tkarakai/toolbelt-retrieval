// The person's settings, kept in the plugin's data folder (`settings.json`). Data schema 1.
//
// Where embeddings come from: the oMLX server's address and the embedding model's name, as oMLX
// lists it. Empty means the usual one. The server's API key is in the Keychain (ToolBelt keeps it,
// under `OMLX_API_KEY`), never in this file. The indexes are in `index/`, one file per caller.
import { dataDir } from "@toolbelt/sdk";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type Settings = { endpoint: string; model: string };
export const SETTINGS_DEFAULTS: Settings = { endpoint: "", model: "" };
/** oMLX's usual address on this Mac, and the embedding model it's set up with by default. */
export const OMLX_ADDRESS = "http://127.0.0.1:8000";
export const DEFAULT_MODEL = "embeddinggemma-2-8bit";
/** The oMLX server's API key, in the Keychain. */
export const OMLX_API_KEY = "omlx/key";

/** The address and model in use: what the person set, else the usual ones. */
export const endpointOf = (s: Settings) => (s.endpoint.trim() || OMLX_ADDRESS).replace(/\/+$/, "");
export const modelOf = (s: Settings) => s.model.trim() || DEFAULT_MODEL;

const file = () => join(dataDir(), "settings.json");

export function loadSettings(): Settings {
	try {
		const stored = JSON.parse(readFileSync(file(), "utf8")) as Partial<Record<keyof Settings, unknown>>;
		const text = (v: unknown) => (typeof v === "string" ? v : "");
		return { endpoint: text(stored.endpoint), model: text(stored.model) };
	} catch {
		return { ...SETTINGS_DEFAULTS };
	}
}

/** Written whole, then renamed over the old file, so a snapshot sees one or the other. */
export function saveSettings(s: Settings) {
	mkdirSync(dataDir(), { recursive: true });
	writeFileSync(`${file()}.tmp`, JSON.stringify({ endpoint: s.endpoint, model: s.model }, null, "\t") + "\n");
	renameSync(`${file()}.tmp`, file());
}
