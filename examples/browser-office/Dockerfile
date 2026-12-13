FROM agent-plane-runner-base:local
USER root
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates python3 libreoffice chromium poppler-utils \
    fonts-dejavu fonts-liberation fonts-noto-core fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* \
 && npm install --global --no-audit --no-fund playwright@1.66.0 \
 && npm cache clean --force
ENV NODE_PATH=/usr/local/lib/node_modules CHROMIUM_PATH=/usr/bin/chromium
USER node
