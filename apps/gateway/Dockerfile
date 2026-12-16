# Multi-stage production Dockerfile for WebBridge Remote MCP Gateway
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable

FROM base AS builder
WORKDIR /app

# Native build toolchain for better-sqlite3
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/gateway/package.json apps/gateway/tsconfig.json ./apps/gateway/

RUN pnpm install --frozen-lockfile --filter @webbridge/shared --filter @webbridge/gateway

COPY packages/shared/src ./packages/shared/src
COPY apps/gateway/src ./apps/gateway/src

RUN pnpm --filter @webbridge/shared build && pnpm --filter @webbridge/gateway build
RUN pnpm --filter @webbridge/gateway --prod deploy /app/deploy

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV WEBBRIDGE_GATEWAY_HOST=0.0.0.0
ENV WEBBRIDGE_GATEWAY_PORT=8787
ENV WEBBRIDGE_GATEWAY_DB_PATH=/data/gateway.sqlite
ENV WEBBRIDGE_ALLOW_LOCAL_DEV_AUTH=false

RUN mkdir -p /data && chown -R node:node /app /data
COPY --from=builder --chown=node:node /app/deploy ./

USER node
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.WEBBRIDGE_GATEWAY_PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
