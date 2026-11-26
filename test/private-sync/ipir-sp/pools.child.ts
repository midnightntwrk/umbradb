/**
 * A process of its own for `pools.test.ts`: the build pool is made once a process, so its size is set in a process
 * that has not used it. Loads the add-on at `argv[2]` with `buildThreads` `argv[3]`, builds a small table, tries
 * another size, and prints what it saw as one line of JSON.
 */

import { IpirSpError, load } from "../../../src/private-sync/ipir-sp/index.js";

const [file, threads] = [process.argv[2]!, Number(process.argv[3])];
const ipir = load({ path: file, buildThreads: threads });
const rows = 2048;
const { table, pool } = await ipir.build({ rows, capacity: 1, cells: new Uint16Array(rows * 2048) });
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
