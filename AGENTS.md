# agent-plane

TypeScript monorepo/service for harness-agnostic managed agent runs.
- Keep dependencies minimal and types strict (`tsc --noEmit`).
- Never commit secrets, API keys, `.env*`, or customer payloads/images.
- Run typecheck + tests before opening a PR; include a concise `show-me`-style PR description.
