# PharmacyPOS — Report & Sync Server (zero runtime dependencies)
# Works on Render / Koyeb / Railway / Fly.io / any Docker host.
#
# The server is plain Node.js with NO npm dependencies, so the image stays
# tiny and the build cannot fail on a dependency step.
FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=4100 \
    DATA_DIR=/tmp/data

WORKDIR /app

COPY package.json ./
COPY server/index.cjs server/report-core.cjs ./server/

# Free hosts use an ephemeral disk. /tmp is writable on every one of them.
# Ensure the data dir and app dir are owned by the non-root `node` user.
RUN mkdir -p /tmp/data && chown -R node:node /app /tmp/data

USER node

EXPOSE 4100

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4100)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Graceful shutdown is handled inside the server (SIGTERM / SIGINT).
CMD ["node", "server/index.cjs"]
