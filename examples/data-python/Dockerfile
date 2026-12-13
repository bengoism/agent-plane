FROM agent-plane-runner-base:local
USER root
COPY --from=ghcr.io/astral-sh/uv:0.9.18 /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/* && uv pip install --no-cache --system --break-system-packages openpyxl
USER node
