# The gateway image: the hosted workspace gateway (GATEWAY_PROFILE=hosted), built from this
# repository's workspace packages. Build from the repository root:
#   docker build -f apps/gateway/Dockerfile -t embody-gateway .
# Release images come from a clean main commit (apps/gateway/deploy/build-image.mjs). The same
# image runs the platform migration as a one-off: `node dist/src/migrate.js`.
# The database CA is not part of the image: mount it and set DATABASE_CA_FILE (see deploy/README.md).
FROM node:24-bookworm-slim AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ packages/
# The GenUI renderer build bundles third-party licenses with this root script.
COPY scripts/bundle-licenses.mjs scripts/
COPY apps/gateway/ apps/gateway/
RUN pnpm install --frozen-lockfile --reporter=append-only --filter "@embody/app-gateway..." \
    && pnpm --filter "@embody/app-gateway..." build

FROM node:24-bookworm-slim AS gateway
WORKDIR /workspace
COPY --from=build --chown=node:node /workspace /workspace
ARG EMBODY_SOURCE_SHA
LABEL org.opencontainers.image.revision=$EMBODY_SOURCE_SHA
USER node
ENV NODE_ENV=production PORT=8080 GATEWAY_PROFILE=hosted
EXPOSE 8080
WORKDIR /workspace/apps/gateway
CMD ["node", "dist/src/index.js"]
