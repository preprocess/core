# Working in this repo

- v0: no backwards compatibility. Rename, remove and break freely; no migrations, shims or deprecations. No production concerns.
- Keep docs current and lean. Every change updates the docs it touches (this repo's README) in the same change; rewrite or delete what no longer matches, never append history. Add a new doc only when asked.
- Code comments state facts about the code, never product opinions or plans.
- Before handing over: `pnpm build && pnpm typecheck && pnpm test && pnpm check:workers`.
