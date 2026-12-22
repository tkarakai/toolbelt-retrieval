# Toolbelt Retrieval

Find by meaning for [Toolbelt](https://github.com/tkarakai/toolbelt) plugins: a shared service
that keeps an index of the rows a plugin sends it and finds them by meaning as well as by words,
with embeddings from oMLX on your Mac. Search for "money for the wedding hall" and find the
task "Pay the venue deposit by Friday".

## Using it

1. Run oMLX on your Mac with an embedding model; EmbeddingGemma 2
   (`mlx-community/embeddinggemma-2-8bit`, listed as `embeddinggemma-2-8bit`) is the default.
   Retrieval never downloads models: oMLX keeps them.
2. Install Retrieval in ToolBelt. Its page, in ToolBelt's Settings → Plugin settings, says whether it finds by meaning, how far each
   plugin's index is embedded and when it last changed, and what it did lately. Under Embeddings,
   set oMLX's address if it isn't the usual one, its API key if it has one (ToolBelt keeps it in
   your Mac's Keychain), and another embedding model if you like: everything is embedded again.
3. A plugin that uses Find by meaning asks for it in its Services section in Settings → Plugins:
   pick Retrieval there. You can stop it, or switch it to another provider, and ask Retrieval to
   delete what it keeps for that plugin.

Without oMLX, or before the model is there, searches still answer, by words alone, and say why.
Each plugin's rows are kept apart, in an index of its own; only the plugins you allow can use it.

## For plugin authors

Declare the service in `toolbelt.json` and call it through ToolBelt:

```json
"services": { "uses": [{ "id": "retrieval", "api": "1.0", "purpose": "Find tasks by what they're about." }] }
```

```ts
await ctx.services.call("retrieval", "upsert", { items: [{ id: "137", title: "Venue", text: "Pay the venue deposit by Friday" }] });
const { mode, reason, hits } = await ctx.services.call("retrieval", "search", { query: "money for the wedding hall" });
```

The methods, their limits and answers are in [docs/architecture.md](docs/architecture.md#the-service).
Check `ctx.services.state("retrieval")` and keep a fallback: the person decides whether it's there.

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun test                          # sandbox; RETRIEVAL_TEST_OMLX=1 also runs the golden set on oMLX
bun run package                   # artifacts/toolbelt-retrieval-<version>-portable.tar.gz
bun scripts/verify-package.ts     # runs that archive alone
```

Try it in ToolBelt's plugin development mode with a disposable, sandboxed profile; sandbox mode
uses a fake embedder and no network. See [AGENTS.md](AGENTS.md) and [docs/releases.md](docs/releases.md).
