# Architecture

Retrieval is a ToolBelt plugin that provides one service, `retrieval` (API 1.0.0, titled "Find by
meaning"), to other plugins through ToolBelt's services broker (Toolbelt `docs/plugins.md`,
"Services"). A plugin that declares `services.uses: [{ id: "retrieval", api: "1.0" }]` sends it its
rows and asks it questions once the person allows that plugin to use Retrieval in Settings →
Plugins. ToolBelt passes each call on with the caller's identity (`caller: { plugin, name, repo }`);
Retrieval never takes a caller's word for who it is.

## Source map

| File | What it holds |
| --- | --- |
| `src/index.ts` | `definePlugin(retrieval())` |
| `src/plugin.ts` | The plugin: the service methods, the screen, the embedding runs and the oMLX check |
| `src/activity.ts` | `Activity`: what Retrieval did (kept, bounded, written to the log) and the callers it has indexes for |
| `src/settings.ts` | The person's settings (`settings.json`) and the Keychain name of the oMLX key |
| `src/embedder.ts` | `OmlxEmbedder` (oMLX's `/v1/embeddings`), `FakeEmbedder` (sandbox, tests), EmbeddingGemma's prompts |
| `src/store.ts` | `Index`: one SQLite file per caller with FTS5 for words and a table of vectors; chunking; limits |
| `src/rank.ts` | Ranking: exact matches, then words and meaning fused by rank |
| `scripts/verify-package.ts` | Runs the built archive alone: screen, indexing, search, forget and its activity entry, prepare |
| `test/retrieval.test.ts` | The service over the SDK's fake host, the store, ranking, and a golden set |
| `test/activity.test.ts` | The activity record (kept, bounded, bursts added together), and the screen and log over the fake host |

## The service

Every method answers for the calling plugin's own index only.

| Method | Params | Answer |
| --- | --- | --- |
| `upsert` | `{ items: [{ id, title?, text }] }`, at most 200 items, `text` at most 64 KB | `{ changed }`: items added or whose title or text changed |
| `remove` | `{ ids: [...] }`, at most 1000 | `{ removed }` |
| `search` | `{ query, limit? }`, `query` at most 1000 characters, `limit` 1–50 (10) | `{ mode, reason?, hits: [{ id, title, passage, why, score }] }` |
| `status` | — | `{ state, model, dims? or reason, items, chunks, embedded }` |
| `clear` | — | `{}`; deletes the caller's index |

`forget` (ToolBelt's, when the person stops the caller's use with "also delete" or removes the
caller with its data) deletes the caller's index too.

`search` answers `mode: "meaning"` when it used the query's embedding, and `mode: "words"` with a
`reason` people can read when embeddings aren't available (oMLX isn't running, refused the key,
doesn't have the model, or didn't answer within 3 s). Either way it answers: a caller shows the
hits and, where it matters, the reason. `why` lists what matched: `id` (a number in the query is
the item's id, as `#137` or `137`), `title` (the whole query is the title), `phrase` (a quoted
phrase), `words` (every content word, each also as a prefix), `meaning`. `score` is 1 for an
exact match, otherwise about 1 for first place by both words and meaning.

Callers own their rows. Retrieval's index is left out of ToolBelt's history snapshots
(`history.exclude: ["index"]`), since it's rebuilt from what callers send: a caller compares
`status().items` with its own count, or keeps its own record of what it sent, and sends again
what's missing. Changing the API: a new major `api` for anything that breaks callers, a new
minor for additions.

## Indexes

`<data>/index/<plugin>-<hash>.sqlite`, one per caller: its plugin id and the first 8 hex digits
of `Bun.hash` of its repository in lower case, so another publisher's plugin with the same id
gets its own. Tables:

- `item` (id, title, hash of title and text): what the caller sent; an `upsert` with the same
  title and text changes nothing.
- `chunk` (item, ord, title, text): the text cut into pieces of about 800 characters at paragraph,
  sentence and word ends, at most 64 per item; a word too long for one chunk is cut.
- `fts`: FTS5 over chunk titles and texts (`unicode61`, diacritics removed), external content.
  Titles weigh 5 times as much in `bm25`.
- `vec` (chunk, model, v): each chunk's embedding per model, unit length, as float32 bytes. Read
  into memory on the first search and kept until it changes; a search compares the query with
  every vector, which is fast enough at the hundreds to tens of thousands of chunks a plugin has.

## Ranking (`src/rank.ts`)

1. Exact matches come first: a number in the query that is an item's id, the whole query as an id
   or title, and quoted phrases.
2. Words: FTS5 with every content word required (`AND`, stop words dropped, each word as a prefix).
   Matching any one word let common words drown meaning on the golden set (R@1 0.92 → 0.54).
3. Meaning: the closest chunks to the query's embedding, best chunk per item, 50 items at most.
4. Words and meaning are fused by reciprocal rank (k = 60) after the exact matches.

The golden set (`test/fixtures/golden.ts`, 24 task-like rows and 25 paraphrased questions) is
the regression check: with EmbeddingGemma 2 through oMLX, R@1 0.92 and R@3 0.96
(`RETRIEVAL_TEST_OMLX=1 bun test`).

## Embeddings

oMLX keeps and serves the model; this plugin never downloads weights or code. `OmlxEmbedder`
calls `GET /v1/models` (is the model there?) and `POST /v1/embeddings` in batches of 32, with
the key as a bearer token when the person set one. The address and model come from the screen's
settings (empty: `http://127.0.0.1:8000` and `embeddinggemma-2-8bit`); the API key is a ToolBelt
secret (`omlx/key`) typed into the settings form's Keychain field, which ToolBelt stores itself and
announces with a `field` event (`field: "key"`). The key is read from the Keychain each time it's
used. EmbeddingGemma models get their prompts (`task: search result | query: …`,
`title: none | text: …`); other models get the text as it is.

On start (active mode) and after each settings change Retrieval checks oMLX, then embeds every
chunk that has no vector from the configured model, in every open index. On start the indexes of
the callers it knows (`activity/activity.json`) open, so the screen lists them and what an earlier
run left without vectors is embedded; any other index opens on its caller's first call. Embedding runs one
at a time; a call during a run asks for another pass. When the model changes, chunks are embedded
again and the old model's vectors are dropped once the new model's are there. A failed check or
run makes search answer by words and is retried every minute.

`search` and `status` wait up to 3 s for a check in progress before answering.

Sandbox mode (`ctx.sandbox`) uses `FakeEmbedder` and reaches no network: words hashed into a
256-dimension vector, so texts sharing words are close. Use it for screens and flows, not for
judging ranking.

## Screen

One settings screen (`role: "settings"`), read-only for agents. ToolBelt 0.46.0 or newer shows it in
Settings → Plugin settings, and Retrieval takes no place in the sidebar:

- **Embeddings**: whether it finds by meaning and with what, or why only by words, and the settings
  form (oMLX address, API key, embedding model).
- **Indexes**: each caller with an open index: its items; By meaning (`100%`, `Embedding 40 of 94`
  while a run goes, or `Stopped at 40 of 94` in the warning tone with why in a few words); and
  Updated, when an `upsert` or `remove` last changed something.
- **Activity** (collapsible where the host offers `ui.collapsible-cards`): the last 50 events,
  newest first, each a short title, a detail line and when.

## Activity and the log

`Activity` (`src/activity.ts`) keeps what Retrieval did in `activity/activity.json`, written whole
and renamed into place; a file that doesn't read starts over, and a failed write is logged, never
failing the call that made it. Each entry is also a line on stderr, which ToolBelt keeps as the
plugin's log, where smaller events go too. Entries name plugins, counts, models, addresses and why
embedding stopped; never an item's text, a query or the API key.

| Event | Screen | Log |
| --- | --- | --- |
| A caller's `upsert` or `remove` changed something | One entry per burst: calls within a minute of its first one are added to it (`OnTrack: 3 items updated, 1 removed`), unless something else about that caller came in between; the first into an empty, never-synced index is its first sync | Every call |
| An index has every chunk embedded | Its first embedding, one of 20 chunks or more, or one finishing what stopped or a new model started | Every run |
| How searches answer: by meaning (with the model) or by words (and why) | When it differs from the last recorded, so a restart or a retry that finds the same adds none; by words with chunks left reads "Embedding stopped" | Also the first after a start |
| A caller's index deleted | By the person (ToolBelt's `forget`) or by the caller (`clear`), with its items | Also a `forget` with nothing to delete |
| Settings: the address, the model (everything embedded again), the API key saved or removed | Each | Each |

The record also keeps each caller with an index (`known`: its plugin, name and repository, and
when its items last changed), dropped when its index is deleted.

## Settings and data

`settings.json` holds `endpoint` and `model` (empty for the usual ones), written whole and
renamed into place. `activity/activity.json` is the activity record. History snapshots leave out
`index` and `activity` (`history.exclude`): the indexes are rebuilt from what callers send, and the
record is a log, not data to restore. Data schema 1; no migration (the files are created when first
needed).
