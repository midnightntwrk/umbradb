#!/usr/bin/env bash
# Times one column block's compile with and without the faster block compile (patch 0002, feature
# `fast-block-compile`): builds the example `block_compile_time` in both builds, runs the two binaries alternately
# (upstream's compile, then the faster one), <runs> times each, and writes the medians. The machine should be otherwise
# idle; the script records its load before and after.
#
#   time-block-compile.sh <output folder> [<runs, default 6>] [<rows,rows,...>]
#
# Writes into the folder: `machine.txt` (CPU, memory, OS, toolchain, load), `runs.jsonl` (one line per run, build and
# row count) and `summary.json` (per build and row count: the median and range of the compile, its hints and its
# packing, in milliseconds, and the ratio of the medians). Exits non-zero if a build or a run fails.
set -euo pipefail

workspace=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
if [ $# -lt 1 ] || [ -z "$1" ]; then
  echo "usage: time-block-compile.sh <output folder> [runs] [rows,rows,...]" >&2
  exit 2
fi
mkdir -p "$1/bin"
out=$(cd "$1" && pwd)
runs=${2:-6}
rows=${3:-2048,8192,16384,32768}

cd "$workspace"
cargo build --locked --release -p ipir-sp-checks --example block_compile_time --no-default-features
cp target/release/examples/block_compile_time "$out/bin/upstream"
cargo build --locked --release -p ipir-sp-checks --example block_compile_time
cp target/release/examples/block_compile_time "$out/bin/fast"

{
  echo "date: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "host: $(uname -srm)"
  if [ "$(uname -s)" = Darwin ]; then
    echo "cpu: $(sysctl -n machdep.cpu.brand_string), $(sysctl -n hw.ncpu) logical cores"
    echo "memory bytes: $(sysctl -n hw.memsize)"
  else
    echo "cpu: $(grep -m1 'model name' /proc/cpuinfo | cut -d: -f2- | sed 's/^ *//'), $(nproc) logical cores"
    echo "memory: $(grep -m1 MemTotal /proc/meminfo | cut -d: -f2- | sed 's/^ *//')"
  fi
  echo "rustc: $(rustc --version)"
  echo "runs: $runs each build, alternately; rows: $rows"
  echo "load before: $(uptime)"
} > "$out/machine.txt"

: > "$out/runs.jsonl"
for run in $(seq 1 "$runs"); do
  for build in upstream fast; do
    "$out/bin/$build" "$rows" | sed "s/^{/{\"run\":$run,\"build\":\"$build\",/" >> "$out/runs.jsonl"
  done
done
echo "load after: $(uptime)" >> "$out/machine.txt"

python3 -I - "$out/runs.jsonl" "$out/summary.json" <<'EOF'
import json, statistics, sys
lines = [json.loads(line) for line in open(sys.argv[1])]
summary = {}
for build in ("upstream", "fast"):
    for rows in sorted({x["rows"] for x in lines}):
        sample = [x for x in lines if x["build"] == build and x["rows"] == rows]
        entry = {"runs": len(sample)}
        for key in ("compileMs", "hintsMs", "packingMs"):
            values = [x[key] for x in sample]
            entry[key] = {"median": round(statistics.median(values), 1),
                          "min": round(min(values), 1), "max": round(max(values), 1)}
        summary.setdefault(str(rows), {})[build] = entry
for rows, builds in summary.items():
    builds["ratio"] = {key: round(builds["upstream"][key]["median"] / builds["fast"][key]["median"], 2)
                       for key in ("compileMs", "hintsMs", "packingMs")}
json.dump(summary, open(sys.argv[2], "w"), indent=2)
open(sys.argv[2], "a").write("\n")
print(json.dumps(summary, indent=2))
EOF
