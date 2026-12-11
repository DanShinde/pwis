# PWIS vault search image. Build context is the repo root (it reuses the
# connector's vault guard and HTTP helpers): docker compose builds it on the host.
FROM node:22.24.0-alpine3.25
# git: fast-forwards the vault checkout before each index pass.
RUN apk add --no-cache git
WORKDIR /app
COPY search/package.json search/package-lock.json search/
RUN cd search && npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY mcp/lib/vault.js mcp/lib/http.js mcp/lib/
COPY search/server.mjs search/
COPY search/lib search/lib
ENV NODE_ENV=production HOME=/tmp
USER 1000:1000
EXPOSE 8660
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:8660/healthz >/dev/null || exit 1
CMD ["node", "search/server.mjs"]
