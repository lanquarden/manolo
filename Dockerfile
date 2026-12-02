FROM node:24.16.0-bookworm-slim@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203 AS base

FROM base AS web-build
WORKDIR /build
COPY web/package.json web/package-lock.json ./web/
RUN npm --prefix web ci --no-audit --no-fund
COPY web/ ./web/
COPY src/workspace-artifact.mjs src/workspace-release.mjs ./src/
COPY tools/build-bundled-next.mjs tools/workspace-artifact.mjs ./tools/
ENV CI=1 NEXT_TELEMETRY_DISABLED=1
ARG MANOLO_BUILD_REVISION=""
RUN node tools/build-bundled-next.mjs build web /build/bundled-next.json "$MANOLO_BUILD_REVISION"

FROM base AS runtime
WORKDIR /app

# Operator tooling for `kubectl exec` debugging and for a worker's own bash tool.
# Nothing in src/ shells out to these; the coding tools reach them as the node user.
# Versions are pinned so a rebuild does not silently change what is in the pod.
ARG MISE_VERSION=2026.11.11
ARG RTK_VERSION=1.2.1
ARG YQ_VERSION=v4.54.3
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        jq \
        ripgrep \
        unzip \
        wget \
        xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    case "$(dpkg --print-architecture)" in \
        amd64) mise_arch=x64; yq_arch=amd64 ;; \
        arm64) mise_arch=arm64; yq_arch=arm64 ;; \
        *) echo "unsupported architecture" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /usr/local/bin/yq \
        "https://github.com/mikefarah/yq/releases/download/${YQ_VERSION}/yq_linux_${yq_arch}"; \
    chmod 0755 /usr/local/bin/yq; \
    curl -fsSL -o /tmp/mise.tar.gz \
        "https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-linux-${mise_arch}.tar.gz"; \
    tar -xzf /tmp/mise.tar.gz -C /tmp mise/bin/mise; \
    install -m 0755 /tmp/mise/bin/mise /usr/local/bin/mise; \
    rm -rf /tmp/mise /tmp/mise.tar.gz; \
    export MISE_DATA_DIR=/tmp/rtk-mise/data MISE_CACHE_DIR=/tmp/rtk-mise/cache; \
    mise install "aqua:rtk-ai/rtk@${RTK_VERSION}"; \
    install -m 0755 "$(mise where "aqua:rtk-ai/rtk@${RTK_VERSION}")/rtk" /usr/local/bin/rtk; \
    rm -rf /tmp/rtk-mise; \
    git --version; jq --version; yq --version; mise --version; rtk --version; curl --version | head -1; wget --version | head -1

COPY --chmod=644 package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src/ ./src/
COPY --chmod=755 tools/ ./tools/
# Trusted by the image, not a local unsigned override. Keep it outside the worker backend fingerprint under src/.
COPY --from=web-build --chmod=644 /build/bundled-next.json ./workspace/bundled-next.json
COPY --chmod=644 web/LICENSE-AI-ELEMENTS web/LICENSE-SHADCN-UI ./workspace/
# Optional for ordinary image deployments; required for the opt-in development launcher.
ARG MANOLO_BUILD_REVISION=""
RUN printf '%s\n' "$MANOLO_BUILD_REVISION" > /app/tools/build-revision \
    && ln -s /app/tools/manolo-update.mjs /usr/local/bin/manolo-update
ENV NODE_ENV=production MANOLO_DATA_DIR=/data HOST=0.0.0.0
# The nonroot runtime must be able to traverse both the source and copied bundle directories.
RUN chmod -R a+rX /app/src /app/workspace && install -d -o node -g node /data
USER node
CMD ["node", "src/worker.mjs"]
