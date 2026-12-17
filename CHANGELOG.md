# Changelog

## Unreleased

## 0.1.0 — 2026-12-17
- First version. Retrieval provides Find by meaning (the `retrieval` service, API 1.0) to plugins you allow in Settings → Plugins: it keeps an index of the rows each plugin sends it, apart from every other plugin's, and finds them by meaning as well as by words. Exact numbers (`#137`), titles and quoted phrases come first; a word match needs every word of the question. Embeddings come from oMLX on your Mac, EmbeddingGemma 2 by default; Retrieval never downloads models. Its screen says whether it finds by meaning, and sets oMLX's address, its API key (kept in your Mac's Keychain by ToolBelt) and the embedding model; another model embeds everything again. Without oMLX or its model, searches answer by words and say why. When you stop a plugin's use and ask to delete what Retrieval keeps for it, or remove that plugin with its data, its index is deleted. Needs ToolBelt 0.41.0 or later.
