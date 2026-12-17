# Repository guidelines

This repository holds the deployment files for Slime, a personal assistant built on OpenClaw. It does not contain OpenClaw's source.

- **This repository is public.** Never commit secrets, tokens, real phone numbers, account or chat ids, store ids, or live configuration values. Use obvious placeholders in code, tests and docs.
- **Secrets** live in git-ignored `.env*` files next to the compose files. Never print their contents.
- **`docker-compose.yml` is upstream's file** for the pinned OpenClaw version. Do not edit it. Put every change in `docker-compose.override.yml`.
- **Key replacement.** Third-party credentials belong in a proxy or sidecar container, not in the gateway. The gateway gets placeholders.
- **Checking a change:** run `docker compose config --quiet`. Applying a change needs Docker access on the host: `docker compose up -d --build <service>`.
- **Sidecars** are TypeScript run with `tsx`. `services/kroger-api` has tests: run `npm test` and `npm run typecheck` in that directory.

## Custom Skills (Slime)

- Custom skills live in `skills/`.
- **Always track skill changes via PR** — when creating or editing a skill locally, open a PR to `kocopelly/open-slime` so the work is git-tracked and reviewable.
- Skills developed locally (`~/.openclaw/skills/` or `workspace/skills/`) are working copies; the repo is the source of truth.
- On merge + pull, local skills get updated from the repo.
- Current custom skills: `email` (Proton Mail via email-api sidecar), `thesession` (TheSession.org Irish music API), `kroger` (Kroger pickup cart via kroger-api sidecar).
