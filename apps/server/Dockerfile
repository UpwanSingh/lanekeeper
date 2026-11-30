# syntax=docker/dockerfile:1.7-labs
# Self-hosted Lanekeeper API (apps/server; ADR 0014). Runs the TypeScript sources directly on Node 26 (type
# stripping), with only the server's production dependencies. Build from the repository root:
#   docker build -f apps/server/Dockerfile -t lanekeeper-server .
# The base image is pinned by digest (node:26-slim, multi-arch index) so a rebuild gets what was tested; Dependabot
# proposes updates. pnpm is the version in package.json's packageManager, checked against its registry sha512.
FROM node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS build
WORKDIR /app
ARG PNPM_VERSION=12.23.0
ARG PNPM_SHA512=02da94ffaf133f46074322afe552f90d40b5f71ae259aefbccdacc5085b1d617e98d65e0131f5748b9b67445978ee5055d7d59a473f1eef0d504854fefcd5975
RUN npm pack --silent "pnpm@$PNPM_VERSION" \
  && echo "$PNPM_SHA512  pnpm-$PNPM_VERSION.tgz" | sha512sum -c - \
  && npm install -g "./pnpm-$PNPM_VERSION.tgz" \
  && rm "pnpm-$PNPM_VERSION.tgz"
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

FROM node:26-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5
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
