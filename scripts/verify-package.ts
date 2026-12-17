// Runs the built archive the way Toolbelt does: extracted into a temporary folder with no source
// checkout or node_modules and a fresh data directory, in sandbox mode (the fake embedder, no
// network). Its screen renders; a caller indexes rows and finds one by meaning through the
// `retrieval` service, with ToolBelt's word for who calls; a forget deletes that caller's index,
// and the activity records the sync and the delete; then a clean prepare and shutdown.
import { $ } from "bun";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_VERSION } from "@toolbelt/sdk";
import { parsePackageManifest } from "@toolbelt/sdk/package";

const version = JSON.parse(await Bun.file("toolbelt.json").text()).version;
const archive = `artifacts/toolbelt-retrieval-${version}-portable.tar.gz`;
const root = mkdtempSync(join(tmpdir(), "retrieval-package-"));
try {
	const pkg = join(root, "package");
	const data = join(root, "data");
	mkdirSync(pkg);
	mkdirSync(data);
	await $`tar -xzf ${archive} -C ${pkg}`;
	const m = parsePackageManifest(await Bun.file(join(pkg, "toolbelt.json")).json());
	const env = { PATH: "/usr/bin:/bin", HOME: root, TOOLBELT_PLUGIN: m.id, TOOLBELT_PLUGIN_VERSION: m.version, TOOLBELT_DATA_DIR: data, TOOLBELT_PACKAGE_ROOT: pkg, TOOLBELT_SANDBOX: "1" };
	const proc = Bun.spawn([process.execPath, join(pkg, "index.js")], { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "inherit", timeout: 15000 });
	const send = (msg: unknown) => proc.stdin.write(JSON.stringify(msg) + "\n");
	const caller = { plugin: "notes", name: "Notes", repo: "someone/notes" };
	const call = (id: string, method: string, params?: unknown) => send({ type: "service-call", id, service: "retrieval", method, ...(params !== undefined && { params }), caller });
	send({ type: "hello", protocol: m.protocol, capabilities: m.capabilities.required, plugin: { id: m.id }, host: { name: "verify", version: HOST_VERSION } });

	const indexes = () => (existsSync(join(data, "index")) ? readdirSync(join(data, "index")).filter((f) => f.endsWith(".sqlite")) : []);
	let buffer = "";
	let step = "ready";
	for await (const bytes of proc.stdout) {
		buffer += new TextDecoder().decode(bytes);
		for (let at; (at = buffer.indexOf("\n")) >= 0; ) {
			const line = buffer.slice(0, at);
			buffer = buffer.slice(at + 1);
			if (!line) continue;
			const msg = JSON.parse(line);
			if (msg.type === "result" && msg.error) throw Error(`Event ${msg.id} failed: ${msg.error}`);
			if (msg.type === "service-result" && !msg.ok) throw Error(`Service call ${msg.id} failed: ${JSON.stringify(msg.error)}`);
			if (msg.type === "ready" && step === "ready") {
				step = "render";
				send({ type: "open", surface: "screen:main", instance: "person" });
			}
			if (msg.type === "render" && step === "render") {
				step = "index";
				call("upsert", "upsert", {
					items: [
						{ id: "1", title: "Deposit", text: "Pay the venue deposit by Friday" },
						{ id: "2", title: "Passport", text: "Renew the passport before the Lisbon trip" },
						{ id: "3", title: "Car", text: "Book the car service for the winter tyres" },
					],
				});
			}
			if (msg.type === "service-result" && msg.id === "upsert") {
				if (msg.data?.changed !== 3) throw Error("Expected three rows indexed");
				step = "search";
				// A moment for the embeddings, which run in the background.
				setTimeout(() => call("search", "search", { query: "the deposit for the venue", limit: 2 }), 200);
			}
			if (msg.type === "service-result" && msg.id === "search") {
				if (msg.data?.mode !== "meaning" || msg.data.hits?.[0]?.id !== "1") throw Error(`Expected the deposit found by meaning, got ${JSON.stringify(msg.data)}`);
				if (indexes().length !== 1) throw Error("Expected one index, the caller's");
				step = "forget";
				send({ type: "service-forget", id: "forget", service: "retrieval", caller });
			}
			if (msg.type === "service-result" && msg.id === "forget") {
				if (indexes().length !== 0) throw Error("Expected the caller's index deleted");
				const activity = await Bun.file(join(data, "activity", "activity.json")).text();
				if (!activity.includes("Deleted Notes' index (3 items)") || !activity.includes("At your request in ToolBelt") || !activity.includes("Notes: first sync, 3 items")) throw Error("Expected the sync and the delete in the activity");
				step = "prepare";
				send({ type: "prepare", requestId: "verify", reason: "upgrade" });
			}
			if (msg.type === "prepared") {
				if (!msg.ready) throw Error("Expected readiness");
				step = "done";
				send({ type: "shutdown" });
				proc.stdin.end();
			}
		}
	}
	if ((await proc.exited) !== 0 || step !== "done") throw Error(`Package contract failed at ${step}`);
	console.log("Clean package: screen, indexing, finding by meaning, forgetting a caller, prepare and shutdown pass.");
} finally {
	rmSync(root, { recursive: true, force: true });
}
