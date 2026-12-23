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

# Gateway: Node and jose only, without Pi or any home runtime.
FROM base AS gateway
COPY --from=deps /opt/manolo/node_modules/jose ./node_modules/jose
COPY gateway/*.mjs ./gateway/
USER 10001:10001
CMD ["node", "gateway/server.mjs"]

# Home (default): one pinned stock Roam home, its proxy and local update CLI.
FROM base AS home
COPY --from=deps /opt/manolo/node_modules ./node_modules
COPY runtime/*.mjs ./runtime/
COPY ops/proxy.mjs ./ops/
COPY updates/*.mjs ./updates/

RUN printf '%s\n' '#!/bin/sh' 'exec /usr/local/bin/node /opt/manolo/updates/request.mjs "$@"' \
      > /usr/local/bin/manolo-update \
    && chmod 0755 /usr/local/bin/manolo-update
USER 10001:10001
CMD ["node", "runtime/home.mjs"]
