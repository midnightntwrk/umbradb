import { writeFileSync } from "node:fs";
import { arch, availableParallelism, cpus, loadavg, platform, release, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { loadIpirClient } from "../../src/private-sync/ipir-sp/client/node.js";
import { type IpirSpPoolName, type IpirSpTable, load } from "../../src/private-sync/ipir-sp/index.js";

/**
 * What full builds cost a table's answers, on the IPIR+SP add-on's two pools (`npm run build:native` first):
 *
 * ```sh
 * npx tsx bench/private-sync/build-pools.ts --out results.json [--seconds 120] [--rounds 2] [--build-threads N]
 * ```
 *
 * A table of 4,096 × 12,288 stays built and answers calls of 32 requests issued at a steady rate (2 a second), open
 * loop: a call is due at its time whatever the calls before it do, and its time runs from when it was due to its
 * answer. Three phases of `--seconds` each:
 *
 * - **A**, alone: the calls, nothing else;
 * - **B**, the control: the same calls while full builds of a 12,288 × 26,624 table run back to back on the **main**
 *   pool, where the answers run;
 * - **C**: the same with the builds on the **build** pool (a quarter of the cores by default, or `--build-threads`, at
 *   a lower priority).
 *
 * The rounds alternate the phases' order (A B C, then C B A, …), and a phase's p99 is the median of its rounds'. In
 * each phase one block of a 16,384-row table is compiled again halfway (a chain block's update shares the main pool with
 * the answers): recorded, not judged. The bound: C's p99 at most 1.5 times A's. The results file names the machine,
 * the date, the add-on's pools and the load averages before and after each phase.
 */

const { values } = parseArgs({
  options: {
    out: { type: "string" },
    seconds: { type: "string", default: "120" },
    rounds: { type: "string", default: "2" },
    rate: { type: "string", default: "2" },
    pause: { type: "string", default: "5" },
    "build-threads": { type: "string" },
    addon: { type: "string" },
  },
});
if (values.out === undefined) throw new Error("--out <file> is required");
const SECONDS = Number(values.seconds);
const ROUNDS = Number(values.rounds);
const RATE = Number(values.rate);
const PAUSE_MS = Number(values.pause) * 1000;
const BUILD_THREADS = values["build-threads"] === undefined ? undefined : Number(values["build-threads"]);
/** The bound: C's p99 over A's. */
const BOUND = 1.5;
const RING = 2048;

const SHAPES = {
  answered: { rows: 4096, cols: 12_288 },
  built: { rows: 12_288, cols: 26_624 },
  compiled: { rows: 16_384, cols: RING },
} as const;
const REQUESTS = 32;

/** Cells of a `rows × cols` table from a seed (xorshift32): content does not change a build's or an answer's work. */
function cells(rows: number, cols: number, seed: number): Uint16Array {
  const out = new Uint16Array(rows * cols);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < out.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xffff;
  }
  return out;
}

const loads = (): [number, number, number] => loadavg().map((l) => Math.round(l * 100) / 100) as [number, number, number];
const round1 = (ms: number): number => Math.round(ms * 10) / 10;

/** The nearest-rank percentile of sorted values. */
function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]!;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  return sorted.length % 2 === 1 ? sorted[Math.floor(mid)]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

interface PhaseResult {
  readonly phase: "A" | "B" | "C";
  readonly round: number;
  readonly builds: IpirSpPoolName | "none";
  readonly loadBefore: [number, number, number];
  readonly loadAfter: [number, number, number];
  readonly calls: { issued: number; answered: number; failed: number; p50: number; p99: number; max: number };
  /** Each build that started during the phase, in milliseconds (the add-on's time on the pool) and wall time. */
  readonly buildsRun: { buildMs: number; wallMs: number; endedAfterPhase: boolean }[];
  readonly compile: { compileMs: number; wallMs: number } | undefined;
}

const ipir = load({
  ...(values.addon === undefined ? {} : { path: values.addon }),
  ...(BUILD_THREADS === undefined ? {} : { buildThreads: BUILD_THREADS }),
});
const machine = {
  cpu: cpus()[0]?.model ?? "unknown",
  cores: availableParallelism(),
  memoryGB: Math.round(totalmem() / 2 ** 30),
  platform: platform(),
  arch: arch(),
  osRelease: release(),
  node: process.version,
  addon: ipir.about,
};
const startedAt = new Date().toISOString();
const loadAtStart = loads();
console.log(`${startedAt} ${machine.cpu}, ${machine.cores} cores, load ${loadAtStart.join(" ")}`);

// The tables: the answered one and the compiled one are built before anything is answered, on the main pool.
const answered = (
  await ipir.build({
    rows: SHAPES.answered.rows,
    capacity: SHAPES.answered.cols / RING,
    cells: cells(SHAPES.answered.rows, SHAPES.answered.cols, 1),
    pool: "main",
  })
).table;
const compiled = (
  await ipir.build({
    rows: SHAPES.compiled.rows,
    capacity: 1,
    cells: cells(SHAPES.compiled.rows, RING, 2),
    pool: "main",
  })
).table;
const builtCells = cells(SHAPES.built.rows, SHAPES.built.cols, 3);

/**
 * The built table's cells block by block (a table of more than 2^27 cells is not given in one array), each block
 * handed over in a turn of the event loop of its own, so that the copies do not hold back the calls' timers.
 */
async function* blocksOf(all: Uint16Array, rows: number): AsyncGenerator<Uint16Array> {
  for (let at = 0; at < all.length; at += rows * RING) {
    await new Promise((resolve) => setImmediate(resolve));
    yield all.subarray(at, at + rows * RING);
  }
}
const pools = ipir.pools();
console.log(`pools: ${JSON.stringify(pools)}`);

// One call of 32 requests for rows spread over the table, sent at every call.
const client = await loadIpirClient();
const reader = client.client({ ...SHAPES.answered, masks: answered.publishedMasks().bytes });
const requests = Array.from({ length: REQUESTS }, (_, i) => reader.request((i * 977 + 5) % SHAPES.answered.rows));
const call = new Uint8Array(requests.reduce((n, r) => n + r.bytes.length, 0));
requests.reduce((at, r) => {
  call.set(r.bytes, at);
  return at + r.bytes.length;
}, 0);
// A few calls first, so that the phases start warm.
for (let i = 0; i < 3; i++) await answered.respond(call);

async function phase(name: "A" | "B" | "C", round: number, table: IpirSpTable): Promise<PhaseResult> {
  const builds: IpirSpPoolName | "none" = name === "A" ? "none" : name === "B" ? "main" : "build";
  const loadBefore = loads();
  const count = Math.round(SECONDS * RATE);
  const interval = 1000 / RATE;
  const start = performance.now() + 50;
  const end = start + SECONDS * 1000;
  const times: number[] = [];
  let failed = 0;
  const calls: Promise<void>[] = [];
  for (let i = 0; i < count; i++) {
    const due = start + i * interval;
    calls.push(
      new Promise<void>((resolve) => {
        setTimeout(
          () => {
            table.respond(call).then(
              () => {
                times.push(performance.now() - due);
                resolve();
              },
              () => {
                failed++;
                resolve();
              },
            );
          },
          Math.max(0, due - performance.now()),
        );
      }),
    );
  }
  const buildsRun: PhaseResult["buildsRun"] = [];
  const building = (async () => {
    if (builds === "none") return;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, start - performance.now())));
    while (performance.now() < end) {
      const t0 = performance.now();
      const built = await ipir.build({
        rows: SHAPES.built.rows,
        capacity: SHAPES.built.cols / RING,
        blocks: blocksOf(builtCells, SHAPES.built.rows),
        pool: builds,
      });
      const wallMs = performance.now() - t0;
      built.table.release();
      buildsRun.push({ buildMs: round1(built.buildMs), wallMs: round1(wallMs), endedAfterPhase: performance.now() > end });
    }
  })();
  let compile: PhaseResult["compile"];
  const compiling = new Promise<void>((resolve, reject) => {
    setTimeout(
      () => {
        const t0 = performance.now();
        compiled.compileBlock(0).then((c) => {
          compile = { compileMs: round1(c.compileMs), wallMs: round1(performance.now() - t0) };
          resolve();
        }, reject);
      },
      Math.max(0, start + (SECONDS * 1000) / 2 - performance.now()),
    );
  });
  await Promise.all([...calls, building, compiling]);
  const sorted = [...times].sort((a, b) => a - b);
  const result: PhaseResult = {
    phase: name,
    round,
    builds,
    loadBefore,
    loadAfter: loads(),
    calls: {
      issued: count,
      answered: times.length,
      failed,
      p50: round1(percentile(sorted, 50)),
      p99: round1(percentile(sorted, 99)),
      max: round1(sorted.at(-1) ?? Number.NaN),
    },
    buildsRun,
    compile,
  };
  const builtNote =
    buildsRun.length === 0
      ? ""
      : `, ${buildsRun.length} builds on ${builds} (median ${round1(median(buildsRun.map((b) => b.wallMs)))} ms)`;
  console.log(
    `round ${round} phase ${name}: p50 ${result.calls.p50} ms, p99 ${result.calls.p99} ms, max ${result.calls.max} ms, ` +
      `${result.calls.answered}/${count} answered${builtNote}, compile ${compile?.wallMs} ms, load ${result.loadBefore.join(" ")} → ${result.loadAfter.join(" ")}`,
  );
  return result;
}

const phases: PhaseResult[] = [];
for (let round = 1; round <= ROUNDS; round++) {
  const order: ("A" | "B" | "C")[] = round % 2 === 1 ? ["A", "B", "C"] : ["C", "B", "A"];
  for (const name of order) {
    phases.push(await phase(name, round, answered));
    await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
  }
}

const byPhase = (name: "A" | "B" | "C") => phases.filter((p) => p.phase === name);
const p99 = (name: "A" | "B" | "C") => round1(median(byPhase(name).map((p) => p.calls.p99)));
const buildWall = (name: "B" | "C") => round1(median(byPhase(name).flatMap((p) => p.buildsRun.map((b) => b.wallMs))));
const summary = {
  p99: { A: p99("A"), B: p99("B"), C: p99("C") },
  bound: BOUND,
  cOverA: Math.round((p99("C") / p99("A")) * 100) / 100,
  bOverA: Math.round((p99("B") / p99("A")) * 100) / 100,
  buildWallMs: { B: buildWall("B"), C: buildWall("C") },
  buildCOverB: Math.round((buildWall("C") / buildWall("B")) * 100) / 100,
  met: p99("C") <= BOUND * p99("A"),
};
const results = {
  measurement: "full builds beside answers, on the add-on's two pools",
  startedAt,
  endedAt: new Date().toISOString(),
  machine,
  loadAtStart,
  loadAtEnd: loads(),
  method: {
    seconds: SECONDS,
    rounds: ROUNDS,
    callsPerSecond: RATE,
    requestsPerCall: REQUESTS,
    shapes: SHAPES,
    buildThreads: BUILD_THREADS ?? "default",
    p99: "nearest rank over a phase's answered calls; a phase's figure is the median of its rounds",
  },
  pools,
  phases,
  summary,
};
writeFileSync(values.out, `${JSON.stringify(results, null, 2)}\n`);
console.log(`summary: ${JSON.stringify(summary)}`);
console.log(`results written to ${values.out}`);
answered.release();
compiled.release();
reader.free();
