#!/bin/sh
# The image's entrypoint: the umbradb CLI. Before `run` it exports the database's history to the file the
# configuration names, so a new image continues the database's revisions (deploy/veritee/README.md).
set -eu
cli="node /app/dist/cli/main.js"
if [ "${1:-}" = run ]; then
  # A stale file from an earlier start would be read by the export's own configuration load.
  rm -f "${UMBRADB_HISTORY_FILE:-/tmp/umbradb.history.json}"
  # A new database has nothing to export; any other failure is left to `run`, which reports it on /status.
  $cli history export --config /app/umbradb.config.ts || echo "start.sh: history export failed (above); running without it" >&2
fi
exec $cli "$@"
