# Node 26.15.1, Linux amd64. Both targets share the base and the unprivileged user.
FROM docker.io/library/node:26.15.1-bookworm@sha256:a5ad957cf0f92452b28bf3bdc9ef1094070a18408402d3cdd6f5afd38ceb6413 AS base
WORKDIR /opt/manolo
RUN groupadd -g 10001 roam \
    && useradd --create-home --uid 10001 --gid 10001 --shell /bin/bash roam
ENV HOME=/home/roam NODE_ENV=production
EXPOSE 8080

FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
    && npm cache clean --force

# Gateway: Node, jose and the local QR encoder, without Pi or any home runtime.
FROM base AS gateway
COPY --from=deps /opt/manolo/node_modules/jose ./node_modules/jose
COPY --from=deps /opt/manolo/node_modules/qrcode-generator ./node_modules/qrcode-generator
COPY gateway/*.mjs ./gateway/
COPY bridge/wire.mjs ./bridge/
USER 10001:10001
CMD ["node", "gateway/server.mjs"]

# Separate private-number adapter. No Pi, gateway token verifier or operator credentials.
FROM base AS whatsapp
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg poppler-utils && rm -rf /var/lib/apt/lists/*
COPY bridge/package*.json ./bridge/
RUN npm ci --prefix bridge --ignore-scripts --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=deps /opt/manolo/node_modules/qrcode-generator ./node_modules/qrcode-generator
COPY gateway/whatsapp-pair.mjs gateway/whatsapp-web.mjs ./gateway/
COPY bridge/*.mjs ./bridge/
USER 10001:10001
CMD ["node", "bridge/service.mjs"]

# Pinned Linux amd64 tools. Verify both releases before extracting anything.
FROM base AS tools
ADD https://github.com/cli/cli/releases/download/v2.108.0/gh_2.108.0_linux_amd64.tar.gz /tmp/gh.tar.gz
ADD https://github.com/jdx/mise/releases/download/v2026.12.15/mise-v2026.12.15-linux-x64 /tmp/mise
RUN echo '09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e  /tmp/gh.tar.gz' | sha256sum -c - \
    && echo '4c77424757584f22625ded67881298f1a7131da2284ad60aab6b765f24c96b2d  /tmp/mise' | sha256sum -c - \
    && mkdir /tools \
    && tar -xzf /tmp/gh.tar.gz -C /tools --strip-components=2 gh_2.108.0_linux_amd64/bin/gh \
    && install -m 0755 /tmp/mise /tools/mise

# Home (default): one pinned stock Roam home, its proxy and local update CLI.
FROM base AS home
RUN apt-get update && apt-get install -y --no-install-recommends tini=0.19.0-1+b3 && rm -rf /var/lib/apt/lists/*
COPY --from=tools /tools/ /usr/local/bin/
# Login shells reset PATH on Debian. Keep the image's pinned tools first in both paths.
ENV PATH="${PATH}:/home/roam/.local/share/mise/shims"
RUN printf '%s\n' 'export PATH="$PATH:$HOME/.local/share/mise/shims"' > /etc/profile.d/manolo-mise.sh
COPY --from=deps /opt/manolo/node_modules ./node_modules
COPY runtime/*.mjs ./runtime/
COPY ops/proxy.mjs ./ops/
COPY updates/*.mjs ./updates/

RUN printf '%s\n' '#!/bin/sh' 'exec /usr/local/bin/node /opt/manolo/updates/request.mjs "$@"' \
      > /usr/local/bin/manolo-update \
    && chmod 0755 /usr/local/bin/manolo-update
USER 10001:10001
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "runtime/home.mjs"]
