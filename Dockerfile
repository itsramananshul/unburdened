# Unburdened: the worker, the agent API/MCP server and the web dashboard in one container.
# Node 26 runs the TypeScript sources directly (type stripping); there is no build step.

FROM node:26.12.1-trixie-slim

ENV NODE_ENV=production \
    UNBURDENED_DATA_DIR=/data \
    UNBURDENED_DASHBOARD_HOST=0.0.0.0 \
    UNBURDENED_DASHBOARD_PORT=8080 \
    UNBURDENED_AGENT_HOST=0.0.0.0

WORKDIR /app

# package-lock.json is used when it is present in the build context.
COPY package.json package-lock.json* ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi \
    && npm cache clean --force

COPY src ./src
COPY config.example.json LICENSE README.md ./

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data

# 8080: dashboard. 8787: agent API. 8788: agent MCP server.
EXPOSE 8080 8787 8788

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.UNBURDENED_DASHBOARD_PORT || 8080) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# The config is /data/config.json. When it does not exist yet the dashboard starts in setup
# mode and the worker and agent wait until it is saved from the browser.
CMD ["node", "src/cli.ts", "serve"]
