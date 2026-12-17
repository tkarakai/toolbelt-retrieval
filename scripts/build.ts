// Bundles the plugin into dist/package, the archive root. `bun run package` (release.config.ts)
// packs it into artifacts/ with its checksums; `bun scripts/verify-package.ts` runs that archive.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const out = "dist/package";
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const result = await Bun.build({ entrypoints: ["src/index.ts"], target: "bun" });
if (!result.success) throw new AggregateError(result.logs, "Building src/index.ts failed");
await Bun.write(`${out}/index.js`, result.outputs[0]!);
writeFileSync(`${out}/toolbelt.json`, readFileSync("toolbelt.json"));
writeFileSync(`${out}/NOTICE`, "Toolbelt Retrieval by Tamas Karakai. The public Toolbelt SDK is bundled.\n");
