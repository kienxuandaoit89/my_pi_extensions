# Repo rules

Global rules live in `~/.pi/agent/AGENTS.md`. Only repo-specific rules here.

## Extensions

- Each extension is a top-level directory named `pi-*`, with its own `package.json`, `README.md`, and `LICENSE`.
- The npm package name starts with `pi-` and matches the directory: `pi-session-id-header/` -> `@kienxuandaoit89/pi-session-id-header`.
- Each extension is an npm workspace of the root package. Run `npm install` at the repo root.
- Register the entry point in the root `package.json` under `pi.extensions` so `pi install git:...` loads it.

## Checks

- Run `npm run lint` and `npm run fmt:check` before committing. `npm run fmt` rewrites files.

## Publishing

- Publish from `.github/workflows/publish.yml` with OIDC trusted publishing. Never add npm tokens or secrets.
- Release: bump `version`, commit, then push a `pi-<name>-v<version>` tag. The workflow checks the tag against the package version.
- A new package name needs one manual `npm publish` before OIDC works.
