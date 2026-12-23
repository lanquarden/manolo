# Node 26.15.1, Linux amd64. The stock home includes git and OpenSSH for the owner's tools.
FROM docker.io/library/node:26.15.1-bookworm@sha256:a5ad957cf0f92452b28bf3bdc9ef1094070a18408402d3cdd6f5afd38ceb6413
WORKDIR /opt/manolo
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund \
    && npm cache clean --force \
    && groupadd -g 10001 roam \
    && useradd --create-home --uid 10001 --gid 10001 --shell /bin/bash roam
COPY gateway/*.mjs ./gateway/
COPY runtime/*.mjs ./runtime/
COPY ops/proxy.mjs ./ops/
USER 10001:10001
ENV HOME=/home/roam NODE_ENV=production
EXPOSE 8080
CMD ["node", "runtime/home.mjs"]
