ARG BASE_IMAGE=agent-plane-runner-base:local
FROM ${BASE_IMAGE}
USER root
COPY --from=ghcr.io/astral-sh/uv:0.9.18 /uv /usr/local/bin/uv
ENV NODE_PATH=/usr/local/lib/node_modules \
    CHROMIUM_PATH=/usr/bin/chromium \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git curl jq ripgrep python3 libreoffice-impress libreoffice-writer \
    poppler-utils chromium libatomic1 fontconfig fonts-dejavu fonts-liberation fonts-crosextra-carlito \
    fonts-noto-core fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*
RUN uv pip install --no-cache --system --break-system-packages playwright==1.66.0 python-pptx python-docx pillow pypdf \
 && mv /usr/local/bin/playwright /usr/local/bin/playwright-python \
 && npm install --global --no-audit --no-fund playwright@1.66.0 \
 && npm cache clean --force
USER node
RUN python3 -c "import pptx, docx, PIL, pypdf, playwright" \
 && python3 -m playwright --version \
 && libreoffice --headless --version && pdftoppm -v && "$CHROMIUM_PATH" --version \
 && node -e "require('playwright')" && test ! -w /app
