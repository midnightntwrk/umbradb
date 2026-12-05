# UmbraDB's container image for TEE deployment

This builds the container image that runs UmbraDB in a [Veritee](https://github.com/input-output-hk/veritee-vm)
confidential VM. The Veritee team does the TEE packaging, deployment and registration from their repository: the
preview project is `projects/umbradb-preview`, documented in `docs/umbradb-preview.md` there. This repository provides
the image and its contract.

| Path | What it is |
|---|---|
| `Dockerfile`, `Dockerfile.dockerignore` | The image: UmbraDB and PostgreSQL 18, built from the repository root |
| `umbradb.config.ts` | The configuration baked into the image as `/app/umbradb.config.ts`: fixed modules, settings from the environment |
| `healthcheck.mjs` | The image's `HEALTHCHECK`: UmbraDB's readiness |
| `start.sh` | The entrypoint: the `umbradb` CLI, which exports the database's history before `run` |

```sh
docker build -f deploy/veritee/Dockerfile -t umbradb-veritee .
```

The workflow `.github/workflows/umbradb-veritee.yml` publishes it for `linux/amd64` to
`ghcr.io/midnightntwrk/umbradb-veritee`. The name marks it as the Veritee build: PostgreSQL bundled, modules fixed.
The package is public. Run the workflow from the Actions tab, or push a tag named `umbradb-veritee/<anything>`. Its
summary gives the digest and whether the image can be pulled anonymously.

Hand over the **digest**, not a tag, from an image that is public. The Warden pulls the image by digest to reproduce
the application disk.

## The contract

- **Configuration.** The modules are fixed in `umbradb.config.ts` (the umbradb host's set from
  `deploy/umbradb.config.ts`, plus `confidential-token-rpc`), so what is stored is fixed by the image digest. Everything about where it runs comes
  from `UMBRADB_*` variables, listed at the top of that file. `UMBRADB_NETWORK` and `UMBRADB_NODE_URL` are required.
  In a TEE they must be set where they are measured (for Veritee, the Compose file), not read from the persistent
  disk. A missing or invalid variable fails `umbradb run` with a message naming it.
- **One image, two roles.** A Veritee application disk embeds a single application image, so the image also contains
  PostgreSQL 18. Its base image is the repository's one PostgreSQL pin, `postgres:18-alpine` in
  `test/postgres-image.ts`. The deployment runs it once as the database, with its own command, and once as UmbraDB
  (the default entrypoint, `umbradb run --config /app/umbradb.config.ts`).
- **Users.** UmbraDB runs as `umbradb`, uid 10001. PostgreSQL runs as `postgres`, uid 70. Both exist in the image, so
  PostgreSQL's peer authentication over a shared socket can map uid 10001 to the `umbradb` role.
- **Database role.** The login needs `CREATEROLE`, because UmbraDB creates its module roles. The database is
  `umbradb_<network>` unless `UMBRADB_DB_NAME` says otherwise.
- **Ports.** The module API is on 8091 and the admin endpoints are on 8081 (defaults, on 0.0.0.0).
- **`confidential-token-rpc`.** It serves the contracts in `UMBRADB_CFT_CONTRACTS` to MetaMask (on preview,
  by default, the ConfidentialFungibleToken contract `aa546c28…0985`). `POST /confidential-token-rpc/v1/registrations`
  carries a holder's secret keys: expose it only through
  the attested proxy, never on the public site. Registrations live in memory, so a restart drops them. Set
  `UMBRADB_PUBLIC_URL` to the API's public base URL so registrations answer whole MetaMask URLs. On a database already
  past height 0, set `UMBRADB_CFT_START` above its cursor (and keep it), or UmbraDB refuses the new entry.
- **Upgrades.** Before `run`, `start.sh` exports the database's own history to `UMBRADB_HISTORY_FILE` (default
  `/tmp/umbradb.history.json`), which the configuration names. A new image then continues the database: an entry whose
  version or data changed, the core's among them, starts at the height after its cursor, as does a module it did not
  run before. A new database has no history to export, and runs from its entries' starts.
- **Holdings.** `confidential-holdings`, `holdings-oz-cft` and `holdings-rest-api` serve the contracts in
  `UMBRADB_HOLDINGS_CONTRACTS` (by default the cft-client test token on preview and preprod; none elsewhere, which
  leaves the modules out). `POST /holdings-rest-api/v1/sessions/open` carries holders' secret keys: expose it only
  through the attested proxy. Sessions live in memory, so a restart drops them.
- **Outbound.** Only the node, over `wss://` on 443.
- **Stopping.** SIGTERM lets the height in progress finish; allow about 60 seconds.
- **Health.** The image's `HEALTHCHECK` asks UmbraDB's `/health/ready` on the admin address
  (`healthcheck.mjs`): a refused or halted process stays live, so readiness is what reports it. A deployment that
  runs the image as PostgreSQL overrides it (`pg_isready` is in the image).
- **Startup order.** UmbraDB refuses, and stays refused, when its database is not reachable at startup, so start it
  only once PostgreSQL accepts connections (`pg_isready` is in the image).
- **Disk.** The preview database was 1.45 GB on 2026-12-01, caught up at height 355,791 on the umbradb host.

`umbradb config check /app/umbradb.config.ts`, given the variables, type-checks and validates the configuration
inside the image. The build runs it with sample settings.

## Not included

The image does not build the IPIR+SP add-on (`npm run build:native`), so it cannot run `mod-dust` or `mod-shielded`.
