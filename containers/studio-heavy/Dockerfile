FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf node_modules/@anthropic-ai/claude-agent-sdk-linux-*-musl \
 && npm install --global --no-audit --no-fund @openai/codex@0.177.3 \
 && npm cache clean --force
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates python3 libreoffice chromium poppler-utils \
    fonts-dejavu fonts-liberation fonts-noto-core fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global --no-audit --no-fund playwright@1.66.0 \
 && npm cache clean --force
ENV NODE_PATH=/usr/local/lib/node_modules CHROMIUM_PATH=/usr/bin/chromium
COPY src ./src
USER node
RUN node --input-type=module -e "await import('./src/runner/container-server.ts')"
EXPOSE 8080
CMD ["node", "src/runner/container-server.ts"]
