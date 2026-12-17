# toolbelt-retrieval — notes for coding agents

Read [README.md](README.md) and [docs/architecture.md](docs/architecture.md). Read
[docs/releases.md](docs/releases.md) before any version, tag or publication work. Keep these
documents accurate when behavior or contracts change; write maintenance references, not diaries.

## Workflow

- Never use the no-mistakes tool, plugin, skill or pipeline. Work directly.
- One agent per checkout. Stop and ask if unexpected edits appear.
- Never commit directly to `main`; use a branch and a PR and let CI pass. The user owns merges;
  merging a validated release PR authorizes its CI publication. Do not enable auto-merge unasked.
- Add user-visible changes to `## Unreleased` in `CHANGELOG.md`. Feature PRs do not bump
  versions; use a release PR.
- Pin workflow actions to full SHAs and keep permissions minimal. Allowed actions are
  GitHub-owned actions, `oven-sh/setup-bun` and `zizmorcore/zizmor-action`.

## Implementation and validation

- Use Bun commands, not node/npm/yarn/pnpm or other test runners. CI uses Bun 1.4.4.
- Depend on the pinned public SDK package. Do not copy SDK source or import a host checkout.
  New host needs are host/SDK contracts: add them in the Toolbelt repo, wait for the SDK release,
  then pin it here with a matching `requires.host`.
- The `retrieval` service's methods and answers are a public contract for the plugins that use
  it: a change that breaks callers needs a new major `api`; additions a new minor.
- Never download models or code at runtime: embeddings come from the oMLX server the person set,
  which manages its own models. Sandbox mode uses the fake embedder and no network.
- Keep each caller's index apart, keyed by ToolBelt's `caller`, never by anything a caller sends.
- Keep the plugin id, the data schema and settings keys stable. Schema changes need a migration.
- Run `bun run typecheck`, `bun test`, `bun run package` and `bun scripts/verify-package.ts`.
  Check the UI in ToolBelt's plugin development mode with a disposable, sandboxed profile. Live
  oMLX checks (`RETRIEVAL_TEST_OMLX=1`) use the person's own server: never reload or reconfigure it.

Follow the [release procedure](docs/releases.md). Local builds create files only. Published bytes
are immutable; corrections require a new version.
