# syntax=docker/dockerfile:1.7-labs
# Self-hosted Lanekeeper API (apps/server; ADR 0014). Runs the TypeScript sources directly on Node 24 (type
# stripping), with only the server's production dependencies. Build from the repository root:
#   docker build -f apps/server/Dockerfile -t lanekeeper-server .
FROM node:24-slim AS build
WORKDIR /app
RUN npm install -g pnpm@12.23.0
# Every workspace manifest first (the frozen lockfile covers them all), so dependency layers cache across
# source changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY --parents packages/*/package.json apps/*/package.json bench/package.json e2e/package.json ./
RUN pnpm install --frozen-lockfile --prod --filter "@lanekeeper/server..."
COPY tsconfig.base.json ./
COPY apps/server ./apps/server
COPY apps/cloud/src ./apps/cloud/src
COPY apps/cloud/migrations ./apps/cloud/migrations
COPY packages/store/src ./packages/store/src
COPY packages/protocol/src ./packages/protocol/src
COPY packages/rules ./packages/rules
COPY packages/room/src ./packages/room/src

FROM node:24-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8080 DATABASE_PATH=/data/lanekeeper.sqlite
WORKDIR /app
COPY --from=build --chown=node:node /app /app
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/server/src/main.ts"]
