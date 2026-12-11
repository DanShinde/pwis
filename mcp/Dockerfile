# PWIS connector image. Build context is the repo root (it reuses the web app's
# sign-in code): docker compose builds it on the host, nothing is pushed anywhere.
FROM node:22.24.0-alpine3.25
# git: approved captures are committed to MyVault like Hermes' own writes.
RUN apk add --no-cache git \
 && install -d -o 1000 -g 1000 -m 700 /data
WORKDIR /app
COPY web/lib/auth.js web/lib/auth.js
COPY web/public/js/otp.js web/public/js/otp.js
COPY mcp/package.json mcp/server.mjs mcp/
COPY mcp/lib mcp/lib
ENV NODE_ENV=production HOME=/tmp
USER 1000:1000
EXPOSE 8650
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:8650/healthz >/dev/null || exit 1
CMD ["node", "mcp/server.mjs"]
