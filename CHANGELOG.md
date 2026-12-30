# Changelog

## Unreleased

## 0.2.3 — 2026-12-30
- Rebuilt with updated development dependencies (Bun types 1.5, TypeScript 7.1). What Retrieval does is unchanged.

## 0.2.2 — 2026-12-22
- Retrieval's page is a settings page: with ToolBelt 0.46.0 or newer it shows in Settings → Plugin settings and Retrieval no longer takes a row in the sidebar or a place in the popover's row of tools. When oMLX refuses the API key, the message says to enter it in Retrieval's settings.

## 0.2.1 — 2026-12-22
- Built with ToolBelt SDK 0.33.0 (was 0.31.0). Its packaging check now runs Retrieval against an empty secret store, as ToolBelt's release check does. What Retrieval does is unchanged.

## 0.2.0 — 2026-12-17
- Retrieval's screen shows what it's doing. Each plugin's index says when it last changed and how far embedding has got ("Embedding 40 of 94"), or where it stopped and why ("Stopped at 40 of 94 · oMLX refused the API key"). A new Activity list keeps the last 50 events across restarts: a plugin's first sync and later ones (a minute's changes together), embedding finished, embedding stopped and searches falling back to words (and back to meaning), a new model or address, the API key saved or removed, and an index deleted at your request in ToolBelt or the plugin's. The same events go to Retrieval's log in ToolBelt, never with your items' text, searches or the API key. Indexes Retrieval knows show again as soon as it starts, before their plugins call.

## 0.1.0 — 2026-12-17
- First version. Retrieval provides Find by meaning (the `retrieval` service, API 1.0) to plugins you allow in Settings → Plugins: it keeps an index of the rows each plugin sends it, apart from every other plugin's, and finds them by meaning as well as by words. Exact numbers (`#137`), titles and quoted phrases come first; a word match needs every word of the question. Embeddings come from oMLX on your Mac, EmbeddingGemma 2 by default; Retrieval never downloads models. Its screen says whether it finds by meaning, and sets oMLX's address, its API key (kept in your Mac's Keychain by ToolBelt) and the embedding model; another model embeds everything again. Without oMLX or its model, searches answer by words and say why. When you stop a plugin's use and ask to delete what Retrieval keeps for it, or remove that plugin with its data, its index is deleted. Needs ToolBelt 0.41.0 or later.
