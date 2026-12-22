# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# UmbraDB's container image (deploy/docker/README.md): UmbraDB alone, PostgreSQL supplied separately. Build from the
# repository root:
#
#   docker build -f deploy/docker/Dockerfile -t umbradb .
#
# The build stage runs on the builder's platform and its output is platform-independent JavaScript and WebAssembly, so
# the final stage has no RUN step and a multi-platform build needs no emulation.

FROM --platform=$BUILDPLATFORM node:24-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c AS build
WORKDIR /src
# .npmrc keeps ignore-scripts=true: no dependency's install script runs.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY . .
# @types (Node.js's) outlives the prune, so that `umbradb config check` also type-checks inside the image.
RUN npm run build \
 && UMBRADB_NETWORK=preprod UMBRADB_NODE_URL=wss://rpc.preprod.midnight.network UMBRADB_DB_HOST=postgres \
    node dist/cli/main.js config check deploy/docker/umbradb.config.ts \
 && cp -a node_modules/@types /tmp/types \
 && npm prune --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@types && mv /tmp/types node_modules/@types \
 && npm pack --silent --pack-destination /tmp \
 && mkdir /app /snapshot \
 && tar -xzf /tmp/umbradb-*.tgz -C /app --strip-components=1 \
 && mv node_modules /app/ \
 && cp deploy/docker/umbradb.config.ts /app/umbradb.config.ts \
 && cp deploy/docker/healthcheck.mjs deploy/docker/start.sh deploy/docker/restore-snapshot.mjs /app/

FROM node:24-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
LABEL org.opencontainers.image.source=https://github.com/midnightntwrk/umbradb
LABEL org.opencontainers.image.description="UmbraDB, a Midnight indexer, with a standard set of modules"
LABEL org.opencontainers.image.licenses=Apache-2.0
# The configuration imports "umbradb", the package's own name, resolved to /app.
COPY --from=build /app /app
COPY --from=build --chown=node:node /snapshot /snapshot
WORKDIR /app
# The base image's unprivileged user.
USER node
EXPOSE 8091 8081
HEALTHCHECK --interval=30s --timeout=10s --start-period=60s --retries=3 CMD ["node", "/app/healthcheck.mjs"]
ENTRYPOINT ["/bin/sh", "/app/start.sh"]
CMD ["run", "--config", "/app/umbradb.config.ts"]
