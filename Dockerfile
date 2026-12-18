# syntax=docker/dockerfile:1.7

# ============================================================================
# Stage 1: Deterministic dependency installation (`pnpm@12.29.0` on Node 24 Alpine)
# ============================================================================
FROM node:24-alpine AS deps
WORKDIR /app

ENV npm_config_manage_package_manager_versions=false
ENV COREPACK_ENABLE_STRICT=0

RUN npm install -g pnpm@12.29.0

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# ============================================================================
# Stage 2: Single-package Turborepo v2 build (`dist/` + `dist-server/*.mjs`)
# ============================================================================
FROM deps AS build
WORKDIR /app

ARG TANAGE_BUILD_SHA=local-dev
ARG TANAGE_BUILD_TIME=""
ARG VITE_SENTRY_DSN=""

ENV TANAGE_BUILD_SHA=${TANAGE_BUILD_SHA}
ENV TANAGE_BUILD_TIME=${TANAGE_BUILD_TIME}
ENV VITE_SENTRY_DSN=${VITE_SENTRY_DSN}
ENV TURBO_TELEMETRY_DISABLED=1

COPY . .
RUN pnpm build && pnpm pwa:verify && pnpm prune --prod

# ============================================================================
# Stage 3: Hardened non-root production runner (ARM64 & AMD64 compatible)
# Includes `postgresql17-client` (~5MB) for symmetric pg_dump / pg_restore
# ============================================================================
FROM node:24-alpine AS runner
WORKDIR /app

RUN apk add --no-cache postgresql17-client

ARG TANAGE_BUILD_SHA=local-dev
ARG TANAGE_BUILD_TIME=""

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8787
ENV TANAGE_BUILD_SHA=${TANAGE_BUILD_SHA}
ENV TANAGE_BUILD_TIME=${TANAGE_BUILD_TIME}

COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/dist-server ./dist-server
COPY --from=build --chown=node:node /app/drizzle ./drizzle

# Pre-create & own writable runtime directories BEFORE dropping to `USER node` (1000:1000)
RUN mkdir -p /app/.data/object-storage /app/.data/backups && chown -R node:node /app/.data

USER node

EXPOSE 8787

# Default HTTP liveness healthcheck for `tanage-api` (overridden by `tanage-worker` in Compose)
HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8787/api/v1/health/live').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "--enable-source-maps", "dist-server/index.mjs"]
