FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d AS agy
ARG TARGETARCH
# Fixed Google release archives. Verify the compressed bytes before extraction.
RUN case "$TARGETARCH" in \
      amd64) arch=x64; file=x64; sha=e27ebe5049e0dd31d5d7340ac02375e15cacc892e879050343ad2446ffb35a5b ;; \
      arm64) arch=arm; file=arm64; sha=81645d3773b58e47a172b714110cc86ac98ff3533d60bd6169b736234817fa32 ;; \
      *) exit 1 ;; \
    esac \
 && node --input-type=module -e 'import { pipeline } from "node:stream/promises"; \
    const r = await fetch(process.argv[1]); if (!r.ok) throw Error(r.status); await pipeline(r.body, process.stdout)' \
    "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.32-6473668667244544/linux-$arch/cli_linux_$file.tar.gz" > agy.tar.gz \
 && echo "$sha  agy.tar.gz" | sha256sum -c - \
 && tar -xzf agy.tar.gz antigravity && chmod 755 antigravity

FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-linux-*-musl \
 && npm install --global --ignore-scripts --no-audit --no-fund @openai/codex@0.177.3 \
 && npm cache clean --force
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=agy /antigravity /usr/local/bin/agy
COPY src ./src
RUN chmod -R go-w /app/src
USER node
RUN test "$(agy --version)" = "1.5.32"
RUN node --input-type=module -e "await import('./src/runner/container-server.ts')"
EXPOSE 8080
CMD ["node", "src/runner/container-server.ts"]
