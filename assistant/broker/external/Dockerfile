# Standalone linux/amd64 broker. No root build context, home or fixture.
FROM docker.io/library/node:26.15.1-bookworm@sha256:a5ad957cf0f92452b28bf3bdc9ef1094070a18408402d3cdd6f5afd38ceb6413 AS base
WORKDIR /opt/manolo
RUN test "$(node -v)" = v26.15.1 && test -x /usr/bin/flock
FROM base AS deps
WORKDIR /opt/manolo/assistant/broker/external
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
FROM base
COPY --from=deps /opt/manolo/assistant/broker/external/node_modules ./assistant/broker/external/node_modules
COPY approval.mjs connect.mjs https.mjs ledger.mjs protocol.mjs ready.mjs retained.mjs server.mjs supervisor.mjs ./assistant/broker/external/
USER 1000:1000
ENTRYPOINT ["node", "assistant/broker/external/supervisor.mjs"]
CMD ["/run/manolo-status", "/var/lib/status-v1/ledger.sqlite"]
