# UmbraDB's container image

`ghcr.io/midnightntwrk/umbradb` runs UmbraDB on any network, with a set of modules covering standard functionality.
It connects to a PostgreSQL 18 database that you supply. The database can be new, created from scratch, or restored
from a snapshot.

| Path | What it is |
|---|---|
| `Dockerfile`, `Dockerfile.dockerignore` | The image, built from the repository root |
| `umbradb.config.ts` | The configuration baked in as `/app/umbradb.config.ts`: fixed modules, settings from `UMBRADB_*` variables |
| `start.sh` | The entrypoint: the `umbradb` CLI, with an optional snapshot restore and a history export before `run` |
| `restore-snapshot.mjs` | Restores the network's newest snapshot into an empty database |
| `healthcheck.mjs` | The image's `HEALTHCHECK`: UmbraDB's `/health/ready` |
| `compose.yaml` | An example deployment, with PostgreSQL alongside |

```sh
docker build -f deploy/docker/Dockerfile -t umbradb .
```

## Publishing

`.github/workflows/umbradb-image.yml` runs on every published GitHub release. It does three things:

1. It builds `linux/amd64` and `linux/arm64` and pushes them as `sha-<commit>`.
2. It checks the pushed image on a runner of each platform.
3. It tags the image:
   - `<version>`: every release, for example `0.10.0` or `0.10.0-rc.3`.
   - `<major>.<minor>`: releases that are not pre-releases.
   - `latest`: the repository's latest release only.

The job summary gives the digest. You can also run the workflow by hand from the Actions tab, with extra tags.

## Running it

At a minimum, set `UMBRADB_NETWORK`, `UMBRADB_NODE_URL` and `UMBRADB_DB_HOST`. The header of `umbradb.config.ts` lists
every setting. The database login needs `CREATEROLE`, because UmbraDB creates its module roles. The default
database name is `umbradb_<network>`.

```sh
UMBRADB_NETWORK=… UMBRADB_NODE_URL=wss://… docker compose -f deploy/docker/compose.yaml up -d
```

- **Ports.** The module API is on 8091 and the admin endpoints are on 8081.
- **Health.** The `HEALTHCHECK` reports readiness, not liveness: a refused or halted process stays live.
- **Stopping.** SIGTERM lets the height in progress finish. Allow about 60 seconds.
- **Your own modules.** Mount a configuration over `/app/umbradb.config.ts`. It imports from `"umbradb"`.

## Modules

- **The core modules:** blocks, transactions and their results, ledger state and parameters, contract states and logs,
  Dust spends and generations, and unshielded outputs.
- **`mod-chain`:** blocks, ranges of blocks, the head, and transactions by hash.
- **`mod-contracts`:** a contract's state, its deploy record and its events.
- **`mod-unshielded`:** an address's unshielded outputs, for wallets that sync by address.
- **`token-metadata` and its API:** MIP-0018 token metadata.
- **The five holdings modules:** confidential token holdings, when there are contracts to serve.

These are also the modules of the published snapshots, so a restored database keeps serving all of them.

The holdings modules serve the contracts in `UMBRADB_HOLDINGS_CONTRACTS`. With none set, the holdings modules are left
out. `POST /holdings/sessions/open` carries holders' secret keys, so do not expose it publicly without care.

The configuration also loads stand-ins for the ten private-sync modules (`mod-shielded*`, `mod-dust*`) that Preprod's
snapshot records. A restore needs every module its history names, and the real ones need the native IPIR+SP add-on,
which this image does not build. The stand-ins serve nothing.

The configuration runs the same set on every network, so `core-contract-tx-states` runs everywhere. Today only
Preprod's snapshot records it from genesis. A Preview or Mainnet snapshot is fine for a new database, but restoring one
of them needs a snapshot that records this module.

## Starting from a snapshot

There are two ways to restore.

**Automatically.** Set `UMBRADB_RESTORE_SNAPSHOT=true`. On each start, `start.sh` runs `restore-snapshot.mjs` before
`umbradb run`:

- If the database is empty, the script downloads the network's newest snapshot from
  `https://snapshots.umbradb.zkdojo.com/snapshots.json` and checks its SHA-256.
- It then runs `umbradb restore`, which checks the chain, the block at the snapshot's height and the ledger state root
  against the node.
- It writes `done` in `UMBRADB_SNAPSHOT_DIR` (default `/snapshot`) and is skipped from then on.

If the database is not empty, or if anything fails, the database is left as it was and `run` syncs from wherever it is.
Give `/snapshot` a volume with room: Preprod's backup is 4.7 GB compressed and about 33 GB decompressed. The decompressed
file is deleted after the restore.

**By hand.** Run the restore with the same settings as `run`, against the empty database, and then start the image
normally:

```sh
docker run --rm -v "$PWD:/backup" -e UMBRADB_NETWORK=… -e UMBRADB_NODE_URL=… -e UMBRADB_DB_HOST=… \
  ghcr.io/midnightntwrk/umbradb restore /backup/<file>.backup --config /app/umbradb.config.ts
```

The restore writes the history into the container. Every `run` exports it again from the database, so the next
container does not need that file.

## Not included

- **PostgreSQL.** Supply it yourself, or use the example in `compose.yaml`.
- **`umbradb backup`.** It needs `pg_dump`, which is not in the image.
- **The IPIR+SP add-on.** Without it, the image cannot run `mod-shielded` or `mod-dust`.
