# Repository guidelines

This repository holds the deployment files for Slime, a personal assistant built on OpenClaw. It does not contain OpenClaw's source.

- **This repository is public.** Never commit secrets, tokens, real phone numbers, account or chat ids, store ids, or live configuration values. Use obvious placeholders in code, tests and docs.
- **Secrets** live in git-ignored `.env*` files next to the compose files. Never print their contents.
- **`docker-compose.yml` is upstream's file** for the pinned OpenClaw version. Do not edit it. Put every change in `docker-compose.override.yml`.
- **Key replacement.** Third-party credentials belong in a proxy or sidecar container, not in the gateway. The gateway gets placeholders.
- **Checking a change:** run `docker compose config --quiet`. Applying a change needs Docker access on the host: `docker compose up -d --build <service>`.
- **Sidecars** are TypeScript run with `tsx`. `services/kroger-api` and `services/drive-api` have tests: run `npm test` and `npm run typecheck` in each directory. `services/email-api` has tests for its attachment checks: run `npm test` there.

## Custom Skills (Slime)

- Custom skills live in `skills/`.
- Slime's working copies live in its workspace (`workspace/skills/`) and can be ahead of this repository.
- **Slime does not open PRs against this repository for now.** KJ paused that workflow on 2026-12-17 until a new one is defined.
- Changes to this repository still go through a PR, because `main` is protected.
- Current custom skills: `email` (Proton Mail via email-api sidecar), `thesession` (TheSession.org Irish music API), `kroger` (Kroger pickup cart via kroger-api sidecar).
