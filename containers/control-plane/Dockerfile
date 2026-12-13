FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm pkg delete dependencies.@anthropic-ai/claude-agent-sdk \
 && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force \
 && install -d -o node -g node -m 0700 /data/traces
COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations
USER node
RUN node --input-type=module -e "await import('./src/server/self-host.ts')"
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1))"]
CMD ["node", "src/server/self-host.ts"]
