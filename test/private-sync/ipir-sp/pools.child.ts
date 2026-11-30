/**
 * A process of its own for `pools.test.ts`: the build pool is made once a process, so its size is set in a process
 * that has not used it. Loads the add-on at `argv[2]` with `buildThreads` `argv[3]`, builds a small table, tries
 * another size, and prints what it saw as one line of JSON. With `argv[4]` `refuse-lowering`, the add-on is first told
 * (a test-only entry) that every build thread's lowering of its priority fails, and the line says what two builds and
 * `onWarning` carried instead; the CPU alone is its answer backend, so that a probe's warning (no GPU here) is none
 * of them.
 */

import { createRequire } from "node:module";
import { IpirSpError, load } from "../../../src/private-sync/ipir-sp/index.js";

const [file, threads, mode] = [process.argv[2]!, Number(process.argv[3]), process.argv[4]];
const rows = 2048;
const cells = new Uint16Array(rows * 2048);
if (mode === "refuse-lowering") {
  (createRequire(import.meta.url)(file) as { testRefuseLowering(): void }).testRefuseLowering();
  const onWarning: string[] = [];
  const ipir = load({
    path: file,
    buildThreads: threads,
    backends: ["cpu"],
    onWarning: (warning) => onWarning.push(warning),
  });
  const warnings: (readonly string[])[] = [];
  for (let i = 0; i < 2; i++) {
    const built = await ipir.build({ rows, capacity: 1, cells });
    warnings.push(built.warnings);
    built.table.release();
  }
  console.log(JSON.stringify({ pools: ipir.pools(), warnings, onWarning }));
} else {
  const ipir = load({ path: file, buildThreads: threads });
  const { table, pool } = await ipir.build({ rows, capacity: 1, cells });
  const builtOn = table.info().pool;
  table.release();
  let refused: { kind: string; message: string } | undefined;
  try {
    load({ path: file, buildThreads: threads + 1 });
  } catch (error) {
    if (!(error instanceof IpirSpError)) throw error;
    refused = { kind: error.kind, message: error.message };
  }
  load({ path: file, buildThreads: threads });
  console.log(JSON.stringify({ pools: ipir.pools(), pool, builtOn, refused }));
}
