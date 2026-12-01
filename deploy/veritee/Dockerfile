# syntax=docker/dockerfile:1
# UmbraDB's container image for TEE deployment (deploy/veritee/README.md). One image holds both UmbraDB and
# PostgreSQL 18, because a Veritee application disk embeds a single application image: the deployment runs it twice,
# as the database and as UmbraDB. The configuration is baked in and reads its settings from the environment
# (umbradb.config.ts). Build from the repository root:
#
#   docker build -f deploy/veritee/Dockerfile -t umbradb-veritee .
#
# Base images are pinned by digest. Deploy the pushed image by its digest as well.

FROM node:24-bookworm@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623 AS build
WORKDIR /src
# .npmrc keeps ignore-scripts=true: no dependency's install script runs.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY . .
# The configuration is type-checked and validated here with sample settings; the deployment supplies the real ones.
# @types (Node.js's) outlives the prune, so that `umbradb config check` also type-checks inside the image.
RUN npm run build \
 && UMBRADB_NETWORK=preview UMBRADB_NODE_URL=wss://rpc.preview.midnight.network \
    node dist/cli/main.js config check deploy/veritee/umbradb.config.ts \
 && cp -a node_modules/@types /tmp/types \
 && npm prune --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@types && mv /tmp/types node_modules/@types \
 && npm pack --silent --pack-destination /tmp \
 && mkdir /app \
 && tar -xzf /tmp/umbradb-*.tgz -C /app --strip-components=1 \
 && mv node_modules /app/ \
 && cp deploy/veritee/umbradb.config.ts /app/umbradb.config.ts
# The IPIR+SP add-on (npm run build:native, for mod-dust and mod-shielded) is not built: the configuration runs neither.

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS node

FROM postgres:18-bookworm@sha256:e742a2668255221388004f3a42b6150a2103f5054ab3a4a93ae9e4f01e551c35
LABEL org.opencontainers.image.source=https://github.com/midnightntwrk/umbradb
COPY --from=node /usr/local/bin/node /usr/local/bin/node
# PostgreSQL's peer authentication maps this uid to the umbradb role, so the user must exist in the image `db` runs.
RUN groupadd --system --gid 10001 umbradb \
 && useradd --system --uid 10001 --gid umbradb --home-dir /app --no-create-home --shell /usr/sbin/nologin umbradb
# The package as npm would install it (package.json's `files`), its production dependencies, and the configuration,
# which imports "umbradb": the package's own name, resolved to /app.
COPY --from=build /app /app
WORKDIR /app
USER umbradb
ENTRYPOINT ["node", "/app/dist/cli/main.js"]
CMD ["run", "--config", "/app/umbradb.config.ts"]
