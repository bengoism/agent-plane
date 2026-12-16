ARG BASE_IMAGE=agent-plane-runner-base:local
FROM ${BASE_IMAGE}
USER root
COPY --from=ghcr.io/astral-sh/uv:0.9.18@sha256:5713fa8217f92b80223bc83aac7db36ec80a84437dbc0d04bbc659cae030d8c9 /uv /usr/local/bin/uv
ENV NODE_PATH=/usr/local/lib/node_modules \
    CHROMIUM_PATH=/usr/bin/chromium \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    EMF_PLUS_DISABLE=1 \
    YUNET_MODEL_PATH=/opt/models/face_detection_yunet_2023mar.onnx

# Chromium's X11 utilities pull in a desktop OpenGL stack. Headless rendering
# uses Chromium's own SwiftShader. Keep the fonts, locale data and copyright files.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git curl jq ripgrep python3 unzip zip file chromium libatomic1 \
    libreoffice-impress-nogui libreoffice-writer-nogui poppler-utils qpdf ghostscript imagemagick librsvg2-bin libcairo2 \
    eot2ttf fontconfig fonts-dejavu fonts-liberation fonts-crosextra-carlito \
    fonts-noto-core fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /usr/share/man /usr/share/info \
    /usr/share/libreoffice/help /usr/lib/libreoffice/share/gallery /usr/lib/libreoffice/share/wizards \
    /usr/share/icons/Adwaita /usr/lib/chromium/libVkLayer_khronos_validation.so \
    /usr/lib/*/dri /usr/lib/*/libLLVM-15.so* /usr/lib/*/libz3.so.* \
 && find /usr/share/doc -type f ! -name copyright -delete \
 && find /usr/lib/python3* -name __pycache__ -type d -prune -exec rm -rf {} +

# Both Playwright bindings use the runner's Node executable.
COPY containers/runner-browser-office/requirements.lock /tmp/requirements.lock
RUN uv pip install --no-cache --system --break-system-packages \
    --require-hashes --no-deps --only-binary :all: -r /tmp/requirements.lock \
 && mv /usr/local/bin/playwright /usr/local/bin/playwright-python \
 && npm install --global --ignore-scripts --no-audit --no-fund playwright@1.66.0 \
 && npm cache clean --force \
 && packages=$(python3 -c 'import sysconfig; print(sysconfig.get_path("purelib"))') \
 && ln -sf /usr/local/bin/node "$packages/playwright/driver/node" \
 && find "$packages" -type d -name tests -prune -exec rm -rf {} +

ARG TARGETARCH
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) arch=x86_64; sha=e2a3e1fd663fe4d1bb9569b8080dd86115194a47cdf3462c98bdcb2f1c453bb8 ;; \
      arm64) arch=aarch64; sha=1446361095f6adec060b7fdab67aa41c3fc223d370fb99e3974d117c5dbe24cd ;; \
      *) echo "Unsupported resvg architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 "https://github.com/linebender/resvg/releases/download/v0.51.0/resvg-linux-$arch.tar.gz" -o /tmp/resvg.tar.gz; \
    echo "$sha  /tmp/resvg.tar.gz" | sha256sum -c -; \
    tar -xzf /tmp/resvg.tar.gz --no-same-owner -C /usr/local/bin resvg; \
    rm /tmp/resvg.tar.gz; \
    install -d -m 0755 /opt/models /usr/share/doc/resvg /usr/share/doc/yunet
ADD --chmod=0644 --checksum=sha256:f5d934dc281b44e0003ee461ac740b18b6629a454decd872c774d34e4ee0b21d \
    https://raw.githubusercontent.com/linebender/resvg/v0.51.0/LICENSE-MIT /usr/share/doc/resvg/copyright
ADD --chmod=0644 --checksum=sha256:c83b8120c50ccbd4c4f96edf53141bdd566ebb8f8e9227e415326aa1b1aba958 \
    https://raw.githubusercontent.com/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_detection_yunet/LICENSE /usr/share/doc/yunet/copyright
ADD --chmod=0644 --checksum=sha256:8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4 \
    https://media.githubusercontent.com/media/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_detection_yunet/face_detection_yunet_2023mar.onnx ${YUNET_MODEL_PATH}

USER node
RUN --network=none set -eu; HOME=$(mktemp -d); export HOME; trap 'rm -rf "$HOME"' EXIT; \
    test ! -w /app; test "$EMF_PLUS_DISABLE" = 1; \
    test -r "$YUNET_MODEL_PATH"; test ! -w "$YUNET_MODEL_PATH"; \
    test -r /usr/share/doc/resvg/copyright; test -r /usr/share/doc/yunet/copyright; \
    for tool in unzip zip file qpdf gs montage rsvg-convert eot2ttf; do command -v "$tool"; done; \
    fc-match sans; resvg --version; \
    python3 -c "import pptx, docx, PIL, pypdf, playwright, matplotlib.pyplot, numpy, pandas, openpyxl, cairosvg, fontTools, altair, vl_convert"; \
    python3 -c 'import cv2, os; cv2.FaceDetectorYN.create(os.environ["YUNET_MODEL_PATH"], "", (320, 320))'; \
    python3 -m playwright --version; \
    libreoffice --headless --version; pdftoppm -v; "$CHROMIUM_PATH" --version; \
    node -e "require('playwright')"
