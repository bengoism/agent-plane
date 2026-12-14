ARG BASE_IMAGE=agent-plane-runner-base:local
FROM ${BASE_IMAGE}
USER root
COPY --from=ghcr.io/astral-sh/uv:0.9.18 /uv /usr/local/bin/uv
RUN apt-get update && apt-get install -y --no-install-recommends git python3 curl jq ripgrep unzip zip file \
 && rm -rf /var/lib/apt/lists/*
USER node
RUN command -v unzip && command -v zip && command -v file && test ! -w /app
