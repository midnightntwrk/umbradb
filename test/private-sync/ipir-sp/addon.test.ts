import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { masksBytes, responseBytes } from "../../../src/private-sync/ipir-sp/client/index.js";
import {
  ADDON_ABI,
  ANSWER_BACKENDS,
  type IpirSpAddon,
  IpirSpError,
  load,
  MAX_CELLS_AT_ONCE,
} from "../../../src/private-sync/ipir-sp/index.js";
import { fromHex, rowCells, tableVectors, vectorFile } from "./client/vectors.js";
import { ADDON_FILE, addonOrSkip, backendsOf, rowOf, rowsRead, tableCells, wallet } from "./helpers.js";

/**
 * The server's add-on through its TypeScript layer: a call of several requests answered off the JavaScript thread as
 * upstream's server answers each, a request the scheme refuses refusing its call, a table allocated for a capacity
 * served block by block, and tables as objects that are released. Skipped, with the reason, when the add-on is not
 * built (`npm run build:native`); the `ipir-sp` workflow builds it and runs these.
 */

const { addon, skip } = addonOrSkip();
const RING = 2048;
const BACKENDS = await backendsOf(addon);

/** Waits for `promise`, counting the ticks of a 2 ms timer meanwhile. */
async function ticksDuring<T>(promise: Promise<T>): Promise<{ value: T; ticks: number }> {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 2);
  try {
    return { value: await promise, ticks };
  } finally {
    clearInterval(timer);
  }
}

/** Detaches `array`'s buffer as `ArrayBuffer.prototype.transfer` does: its memory goes to the buffer returned. */
function detach(array: Uint16Array): ArrayBuffer {
  return (array.buffer as ArrayBuffer & { transfer(length?: number): ArrayBuffer }).transfer(16);
}

async function refusal(promise: Promise<unknown>): Promise<IpirSpError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(IpirSpError);
  return error as IpirSpError;
}

describe.skipIf(addon === undefined)(`the server's add-on${skip}`, () => {
  const ipir = addon as IpirSpAddon;

  it("reports its interface, its features, its backends, the profile and the sizes", () => {
    expect(ipir.about.abi).toBe(ADDON_ABI);
    expect(ipir.about.backends).toContain("cpu");
    expect(ipir.about.known).toEqual(["cuda", "metal", "wgpu", "cpu"]);
    expect(ipir.about.known).toEqual([...ANSWER_BACKENDS]);
    const features = ["fast-block-compile", "cuda", "cuda-13", "cuda-12", "metal", "wgpu"];
    for (const feature of ipir.about.features) expect(features).toContain(feature);
    // The native CUDA backend is built with the bindings of one CUDA release, and is tried first.
    const cuda = ipir.about.features.includes("cuda");
    expect(ipir.about.backends.includes("cuda")).toBe(cuda);
    if (cuda) {
      expect(ipir.about.features.filter((f) => f.startsWith("cuda-"))).toHaveLength(1);
      expect(ipir.about.backends.indexOf("cuda")).toBe(0);
    }
    // The native Metal backend builds on macOS only, and is then tried before `wgpu`.
    if (process.platform !== "darwin") expect(ipir.about.backends).not.toContain("metal");
    if (ipir.about.backends.includes("metal")) expect(ipir.about.backends.indexOf("metal")).toBe(cuda ? 1 : 0);
    const setup = ipir.setup(2048);
    expect(setup.profile).toMatchObject({ name: "ipir-sp-1", ring: 2048, qBits: 54, pBits: 16, maskBits: 29 });
    expect(setup.rows).toBe(2048);
    expect(Buffer.from(setup.setupId).toString("hex")).toBe(tableVectors()[0]!.setupId);
    expect(ipir.sizes(2048, 2048)).toEqual({
      requestBytes: 40_228,
      responseBytes: 5700,
      masksBytes: 14_884,
      blockMasksBytes: 14_848,
    });
    expect(() => ipir.sizes(2048, 1000)).toThrow(/multiple of 2048/);
    expect(() => ipir.setup(1000)).toThrow(IpirSpError);
  });

  it("answers as upstream's server does: the client's vectors, byte for byte", async () => {
    for (const vector of tableVectors()) {
      const cells = tableCells(vector.rows, vector.cols);
      const { table, blockMasks } = await ipir.build({ rows: vector.rows, capacity: vector.cols / RING, cells });
      const masks = table.publishedMasks().bytes;
      expect(masks).toEqual(vectorFile(vector.masks));
      expect(blockMasks).toHaveLength(vector.cols / RING);
      const w = await wallet({ rows: vector.rows, cols: vector.cols, masks });
      for (const read of vector.reads) {
        w.random.next(fromHex(read.randomness));
        const call = w.call([read.row]);
        const answers = await table.respond(call.bytes);
        expect(answers).toEqual(vectorFile(read.answer));
        expect(call.decode(answers)[0]).toEqual(rowCells(vector.rows, vector.cols, read.row));
      }
      w.free();
      table.release();
    }
  });

  it("reads an array given to a call during the call only: changed or detached after it, the cells at the call count", async () => {
    const rows = 2048;
    const cells = tableCells(rows, 2 * RING, 31);
    const reference = await ipir.build({ rows, capacity: 3, cells: cells.slice() });
    const wanted = reference.table.publishedMasks().bytes;

    // A build whose array is changed on the same tick, then one whose array is detached and its memory reused.
    const changed = cells.slice();
    const building = ipir.build({ rows, capacity: 3, cells: changed });
    changed.fill(0);
    const detached = cells.slice();
    const building2 = ipir.build({ rows, capacity: 3, cells: detached });
    const moved = new Uint16Array(detach(detached));
    expect(detached.length).toBe(0);
    moved.fill(0x5555);
    const reused = new Uint16Array(cells.length).fill(0xaaaa);
    const [one, two] = await Promise.all([building, building2]);
    expect(reused[0]).toBe(0xaaaa);
    for (const built of [one, two]) {
      expect(built.blockMasks).toEqual(reference.blockMasks);
      expect(built.table.publishedMasks().bytes).toEqual(wanted);
      const w = await wallet({ rows, cols: 2 * RING, masks: wanted });
      const call = w.call(rowsRead(rows));
      call
        .decode(await built.table.respond(call.bytes))
        .forEach((row, i) => expect(row).toEqual(rowOf(cells, rows, rowsRead(rows)[i]!)));
      w.free();
    }

    // A prepared block, from whole cells changed after the call, and from a run whose cells are detached after it.
    const third = tableCells(rows, RING, 32);
    const record = Uint16Array.from({ length: 49 }, (_, i) => 0xd000 + i);
    const wantedThird = await reference.table.prepareBlock(2, { cells: third.slice() });
    const wantedRun = await reference.table.prepareBlock(1, {
      runs: [{ row: 5, col: RING + 100, cells: record.slice() }],
    });
    const thirdGiven = third.slice();
    const preparing = reference.table.prepareBlock(2, { cells: thirdGiven });
    thirdGiven.fill(0);
    const runGiven = record.slice();
    const preparingRun = one.table.prepareBlock(1, { runs: [{ row: 5, col: RING + 100, cells: runGiven }] });
    detach(runGiven);
    expect((await preparing).masks).toEqual(wantedThird.masks);
    expect((await preparingRun).masks).toEqual(wantedRun.masks);

    // A write and a call: the cells and the requests are copied at the call too.
    const run = Uint16Array.of(1, 2, 3);
    two.table.write(7, 9, run);
    run.fill(9);
    const compiled = await two.table.compileBlock(0);
    const after = cells.slice();
    [1, 2, 3].forEach((v, i) => {
      after[(9 + i) * rows + 7] = v;
    });
    const fresh = await ipir.build({ rows, capacity: 3, cells: after });
    expect(compiled.masks).toEqual(fresh.blockMasks[0]);
    const w = await wallet({ rows, cols: 2 * RING, masks: wanted });
    const call = w.call(rowsRead(rows));
    const bytes = call.bytes.slice();
    const answering = reference.table.respond(bytes);
    bytes.fill(0);
    call.decode(await answering).forEach((row, i) => expect(row).toEqual(rowOf(cells, rows, rowsRead(rows)[i]!)));
    w.free();
    for (const t of [reference, one, two, fresh]) t.table.release();
  });

  it("a layer object's first build, which waits for the probe, builds from the cells as they were at the call", async () => {
    const rows = 2048;
    const cells = tableCells(rows, RING, 33);
    const reference = await ipir.build({ rows, capacity: 1, cells: cells.slice() });
    // Each object from load() probes before its first build; the caller changes or detaches its array meanwhile.
    const changed = cells.slice();
    const building = load({ path: ADDON_FILE }).build({ rows, capacity: 1, cells: changed });
    changed.fill(0);
    const detached = cells.slice();
    const building2 = load({ path: ADDON_FILE }).build({ rows, capacity: 1, cells: detached });
    new Uint16Array(detach(detached)).fill(0x5555);
    for (const built of await Promise.all([building, building2])) {
      expect(built.blockMasks).toEqual(reference.blockMasks);
      built.table.release();
    }
    reference.table.release();
  });

  it("builds a table block by block as from one array, and refuses one array of more cells than one call copies", async () => {
    const rows = 2048;
    const cells = tableCells(rows, 3 * RING, 41);
    const whole = await ipir.build({ rows, capacity: 4, cells });
    // One array reused for every block: each is copied when it is given.
    const part = new Uint16Array(rows * RING);
    async function* parts(): AsyncGenerator<Uint16Array> {
      for (let block = 0; block < 3; block++) {
        part.set(cells.subarray(block * rows * RING, (block + 1) * rows * RING));
        yield part;
      }
    }
    const byBlocks = await ipir.build({ rows, capacity: 4, blocks: parts() });
    expect(byBlocks.blockMasks).toEqual(whole.blockMasks);
    expect(byBlocks.table.publishedMasks().bytes).toEqual(whole.table.publishedMasks().bytes);
    expect(byBlocks.table.info()).toMatchObject({ capacity: 4, blocks: 3 });
    // Several blocks in one part, from a plain array of parts.
    const twoAndOne = await ipir.build({
      rows,
      capacity: 3,
      blocks: [cells.subarray(0, 2 * rows * RING), cells.subarray(2 * rows * RING)],
    });
    expect(twoAndOne.blockMasks).toEqual(whole.blockMasks);
    const before = ipir.tableCount();
    const refusedWith = (says: string) => ({ kind: "invalid", message: expect.stringContaining(says) });
    await expect(ipir.build({ rows, capacity: 2, blocks: [cells] })).rejects.toMatchObject(refusedWith("1 to 2 blocks"));
    await expect(ipir.build({ rows, capacity: 2, blocks: [] })).rejects.toMatchObject(
      refusedWith("at least one column block"),
    );
    await expect(ipir.build({ rows, capacity: 2, blocks: [cells.subarray(1, rows * RING)] })).rejects.toMatchObject(
      refusedWith("whole column blocks"),
    );
    expect(ipir.tableCount()).toBe(before);
    // 3 blocks of 32,768 rows: more than one call copies (allocated as zeros, never written).
    const large = new Uint16Array(32_768 * RING * 3);
    expect(large.length).toBeGreaterThan(MAX_CELLS_AT_ONCE);
    await expect(ipir.build({ rows: 32_768, capacity: 3, cells: large })).rejects.toMatchObject(
      refusedWith("give them as blocks"),
    );
    for (const t of [whole, byBlocks, twoAndOne]) t.table.release();
  });

  for (const backend of BACKENDS) {
    describe(`with the ${backend} backend`, () => {
      it("a call of 32 gives the answers of 32 calls of one, in order, and the JavaScript thread stays free", async () => {
        const [rows, cols] = [4096, 12_288];
        const cells = tableCells(rows, cols, 7);
        const built = await ticksDuring(ipir.build({ rows, capacity: cols / RING, cells, backend }));
        expect(built.ticks).toBeGreaterThan(0);
        const { table } = built.value;
        expect(table.info().backend).toBe(backend);
        const w = await wallet({ rows, cols, masks: table.publishedMasks().bytes });
        const picked = Array.from({ length: 32 }, (_, i) => (i * 977 + 5) % rows);
        const call = w.call(picked);
        const answered = await ticksDuring(table.answer(call.bytes));
        expect(answered.ticks).toBeGreaterThan(0);
        expect(answered.value).toMatchObject({ count: 32, backend, warnings: [] });
        const answers = answered.value.answers;
        const each = responseBytes(cols);
        expect(answers.length).toBe(32 * each);
        const one = call.bytes.length / 32;
        for (let i = 0; i < 32; i += 5) {
          const alone = await table.respond(call.bytes.subarray(i * one, (i + 1) * one));
          expect(alone).toEqual(answers.subarray(i * each, (i + 1) * each));
        }
        call.decode(answers).forEach((row, i) => expect(row).toEqual(rowOf(cells, rows, picked[i]!)));
        w.free();
        table.release();
      });

      it("a request the scheme refuses refuses its whole call", async () => {
        const rows = 2048;
        const { table } = await ipir.build({ rows, capacity: 1, cells: tableCells(rows, RING), backend });
        const w = await wallet({ rows, cols: RING, masks: table.publishedMasks().bytes });
        const call = w.call(Array.from({ length: 32 }, (_, i) => i));
        const one = call.bytes.length / 32;
        const bad = call.bytes.slice();
        bad.set(new TextEncoder().encode("RNQ1"), 17 * one);
        let error = await refusal(table.respond(bad));
        expect(error.kind).toBe("refused");
        expect(error.message).toMatch(/^request 17 of the call is refused, so the call is: .*magic/);
        bad.set(call.bytes.subarray(17 * one, 17 * one + 4), 17 * one);
        bad[17 * one + 4] = bad[17 * one + 4]! ^ 1;
        error = await refusal(table.respond(bad));
        expect(error.kind).toBe("refused");
        expect(error.message).toContain("another table setup");
        error = await refusal(table.respond(call.bytes.subarray(0, one + 1)));
        expect(error.message).toContain("whole requests");
        error = await refusal(table.respond(new Uint8Array(0)));
        expect(error.message).toContain("at least one request");
        // The same call without the damage is answered.
        expect((await table.respond(call.bytes)).length).toBe(32 * responseBytes(RING));
        w.free();
        table.release();
      });

      it("a table for 6 blocks with records in 2 answers 2 blocks, and 3 once records reach the third", async () => {
        const rows = 2048;
        const cells = tableCells(rows, 3 * RING, 11);
        const { table, blockMasks } = await ipir.build({
          rows,
          capacity: 6,
          cells: cells.subarray(0, 2 * rows * RING),
          backend,
        });
        expect(table.capacity).toBe(6);
        expect(table.blocks).toBe(2);
        expect(blockMasks).toHaveLength(2);
        expect(table.info()).toMatchObject({ rows, capacity: 6, blocks: 2, growable: true, pending: [] });
        expect(table.info().cellsBytes).toBe(6 * RING * rows * 2);
        let w = await wallet({ rows, cols: 2 * RING, masks: table.publishedMasks().bytes });
        expect((await table.respond(w.call([3]).bytes)).length).toBe(responseBytes(2 * RING));
        w.free();
        // The third block's records, written row by row (a record is a run of cells along a row).
        for (let row = 0; row < rows; row++) {
          expect(table.write(row, 2 * RING, rowOf(cells, rows, row).subarray(2 * RING))).toEqual([2]);
        }
        expect(table.info().pending).toEqual([2]);
        await expect(table.compileBlock(3)).rejects.toMatchObject({ kind: "invalid" });
        const compiled = await table.compileBlock(2);
        expect(compiled).toMatchObject({ block: 2, blocks: 3 });
        expect(compiled.masks).toEqual(table.masks(2).bytes);
        expect(compiled.compileMs).toBeGreaterThan(0);
        expect(table.blocks).toBe(3);
        expect(table.masks(0).bytes).toEqual(blockMasks[0]);
        expect(table.masks(1).bytes).toEqual(blockMasks[1]);
        const masks = table.publishedMasks().bytes;
        expect(masks.length).toBe(masksBytes(3 * RING));
        w = await wallet({ rows, cols: 3 * RING, masks });
        const call = w.call(rowsRead(rows));
        const answers = await table.respond(call.bytes);
        expect(answers.length).toBe(4 * responseBytes(3 * RING));
        call.decode(answers).forEach((row, i) => expect(row).toEqual(rowOf(cells, rows, rowsRead(rows)[i]!)));
        w.free();
        table.release();
      });

      it("blocks prepared aside are served together, and a call answers with the blocks served when it was made", async () => {
        const rows = 2048;
        const cells = tableCells(rows, 3 * RING, 21);
        const { table, blockMasks } = await ipir.build({
          rows,
          capacity: 4,
          cells: cells.subarray(0, 2 * rows * RING),
          backend,
        });
        const oldMasks = table.publishedMasks().bytes;
        // Once served: block 1 with a record written by a run, block 2 from whole new cells.
        const after = cells.slice();
        const record = Uint16Array.from({ length: 49 }, (_, i) => 0xc000 + i);
        record.forEach((value, i) => {
          after[(RING + 300 + i) * rows + 1234] = value;
        });
        const one = await table.prepareBlock(1, { runs: [{ row: 1234, col: RING + 300, cells: record }] });
        const two = await table.prepareBlock(2, { cells: cells.slice(2 * rows * RING) });
        expect([one.block, two.block]).toEqual([1, 2]);
        expect(table.info()).toMatchObject({ blocks: 2, prepared: [one.id, two.id], pending: [] });
        const read = [...rowsRead(rows), 1234];
        // A call made just before the serve, in the same turn of the event loop, answers with the old blocks.
        const before = await wallet({ rows, cols: 2 * RING, masks: oldMasks });
        const early = before.call(read);
        const answering = table.respond(early.bytes);
        expect(table.serve([two, one])).toMatchObject({ blocks: 3, generation: 2, served: [1, 2] });
        const old = await answering;
        expect(old.length).toBe(read.length * responseBytes(2 * RING));
        early.decode(old).forEach((row, i) => expect(row).toEqual(rowOf(cells.subarray(0, 2 * rows * RING), rows, read[i]!)));
        // After it, both new blocks at once.
        expect(table.info()).toMatchObject({ blocks: 3, prepared: [] });
        expect(table.masks(0).bytes).toEqual(blockMasks[0]);
        expect(table.masks(1).bytes).toEqual(one.masks);
        expect(table.masks(2).bytes).toEqual(two.masks);
        const now = await wallet({ rows, cols: 3 * RING, masks: table.publishedMasks().bytes });
        const late = now.call(read);
        late.decode(await table.respond(late.bytes)).forEach((row, i) => expect(row).toEqual(rowOf(after, rows, read[i]!)));
        // A block written after it was prepared is refused, and stays prepared until discarded.
        const stale = await table.prepareBlock(0);
        table.write(0, 0, Uint16Array.of(1));
        expect(() => table.serve([stale])).toThrow(
          expect.objectContaining({ kind: "invalid", message: expect.stringContaining("changed since prepared block") }),
        );
        expect(table.discard(stale)).toBe(true);
        expect(table.info().prepared).toEqual([]);
        before.free();
        now.free();
        table.release();
      });
    });
  }

  it("a prepared block is its table's, is dropped once it can no longer be served, and a table keeps a few", async () => {
    const rows = 2048;
    const [a, b] = await Promise.all([
      ipir.build({ rows, capacity: 2, cells: tableCells(rows, RING, 51) }),
      ipir.build({ rows, capacity: 2, cells: tableCells(rows, RING, 52) }),
    ]);
    const fromA = await a.table.prepareBlock(0, { runs: [{ row: 1, col: 1, cells: Uint16Array.of(9, 9) }] });
    const fromB = await b.table.prepareBlock(0, { runs: [{ row: 2, col: 2, cells: Uint16Array.of(8, 8) }] });
    expect(fromA.id).not.toBe(fromB.id);
    expect([fromA.table, fromB.table]).toEqual([a.table.info().number, b.table.info().number]);
    // Table B given table A's prepared block: refused, by the layer for the object and by the add-on for its number.
    expect(() => b.table.serve([fromA])).toThrow(
      expect.objectContaining({ kind: "invalid", message: expect.stringContaining("not this table's") }),
    );
    expect(() => b.table.serve([fromA.id])).toThrow(
      expect.objectContaining({ kind: "invalid", message: expect.stringContaining("this table has no prepared block") }),
    );
    expect(() => b.table.discard(fromA)).toThrow(expect.objectContaining({ kind: "invalid" }));
    expect(b.table.discard(fromA.id)).toBe(false);
    expect(b.table.masks(0).bytes).toEqual(b.blockMasks[0]);
    expect(a.table.info().prepared).toEqual([fromA.id]);
    // Two prepared blocks of one block: serving one drops the other, which could no longer be served.
    const other = await b.table.prepareBlock(0);
    await expect(b.table.prepareBlock(1)).rejects.toMatchObject({ kind: "invalid" });
    expect(b.table.serve([fromB])).toMatchObject({ served: [0], dropped: [other.id] });
    expect(b.table.info().prepared).toEqual([]);
    // A table keeps at most its capacity of prepared blocks and preparations in flight.
    const first = b.table.prepareBlock(0);
    const second = b.table.prepareBlock(1);
    await expect(b.table.prepareBlock(1)).rejects.toMatchObject({
      kind: "invalid",
      message: expect.stringContaining("the most it keeps (its capacity, 2)"),
    });
    await Promise.all([first, second]);
    expect(b.table.discard(await first)).toBe(true);
    expect((await b.table.prepareBlock(0)).block).toBe(0);
    a.table.release();
    b.table.release();
  });

  it("tells V8 of a table's memory when it is registered and when it is released", async () => {
    // What the add-on told V8 of for the tables it holds, and V8's own count, which Node's buffers move too (Node does
    // not show it in `process.memoryUsage()`).
    const raw = createRequire(import.meta.url)(ADDON_FILE) as { testExternalMemory(): { told: number; reported: number } };
    const rows = 2048;
    const before = raw.testExternalMemory().reported;
    const { table } = await ipir.build({ rows, capacity: 4, cells: tableCells(rows, 2 * RING, 53) });
    const { cellsBytes, packingBytes } = table.info();
    expect(cellsBytes).toBe(4 * rows * RING * 2);
    expect(raw.testExternalMemory().reported - before).toBe(cellsBytes + packingBytes);
    // The release, bracketed on one turn of the event loop: V8's count falls by the table's bytes.
    const held = raw.testExternalMemory().told;
    table.release();
    const after = raw.testExternalMemory();
    expect(Math.abs(held - after.told - (cellsBytes + packingBytes))).toBeLessThan(2 ** 20);
    expect(after.reported).toBe(before);
  });

  it("refuses an unknown backend, a shape the profile refuses and cells that are not whole blocks", async () => {
    const cells = tableCells(2048, RING);
    await expect(ipir.build({ rows: 2048, capacity: 1, cells, backend: "abacus" })).rejects.toMatchObject({
      kind: "invalid",
      message: expect.stringContaining('no answer backend "abacus"'),
    });
    await expect(ipir.build({ rows: 2048, capacity: 1, cells: cells.subarray(1) })).rejects.toMatchObject({
      kind: "invalid",
      message: expect.stringContaining("whole column blocks"),
    });
    await expect(ipir.build({ rows: 2048, capacity: 0, cells })).rejects.toMatchObject({ kind: "invalid" });
    await expect(ipir.build({ rows: 32_768, capacity: 17, cells: tableCells(32_768, RING) })).rejects.toMatchObject({
      kind: "invalid",
      message: expect.stringContaining("2^30 cells"),
    });
    const { table } = await ipir.build({ rows: 2048, capacity: 2, cells });
    expect(() => table.write(2048, 0, new Uint16Array(1))).toThrow(/row 2048 is outside/);
    expect(() => table.write(0, 2 * RING, new Uint16Array(1))).toThrow(/do not fit/);
    expect(() => table.masks(1)).toThrow(/block 1 is not served/);
    table.release();
  });

  it("release frees a table, a released table is refused, and two tables answer at once", async () => {
    const before = ipir.tableCount();
    const rows = 2048;
    const [a, b] = await Promise.all([
      ipir.build({ rows, capacity: 1, cells: tableCells(rows, RING, 1) }),
      ipir.build({ rows, capacity: 2, cells: tableCells(rows, 2 * RING, 2) }),
    ]);
    expect(ipir.tableCount()).toBe(before + 2);
    const wa = await wallet({ rows, cols: RING, masks: a.table.publishedMasks().bytes });
    const wb = await wallet({ rows, cols: 2 * RING, masks: b.table.publishedMasks().bytes });
    const [ca, cb] = [wa.call(rowsRead(rows)), wb.call(rowsRead(rows))];
    const [ra, rb] = await Promise.all([a.table.respond(ca.bytes), b.table.respond(cb.bytes)]);
    ca.decode(ra).forEach((row, i) => expect(row).toEqual(rowOf(tableCells(rows, RING, 1), rows, rowsRead(rows)[i]!)));
    cb.decode(rb).forEach((row, i) =>
      expect(row).toEqual(rowOf(tableCells(rows, 2 * RING, 2), rows, rowsRead(rows)[i]!)),
    );
    // A release while an answer is in flight: the answer ends with its table, then the table is gone.
    const inFlight = a.table.respond(ca.bytes);
    a.table.release();
    expect(await inFlight).toEqual(ra);
    expect(a.table.released).toBe(true);
    a.table.release();
    expect(ipir.tableCount()).toBe(before + 1);
    await expect(a.table.respond(ca.bytes)).rejects.toMatchObject({ kind: "released" });
    expect(() => a.table.info()).toThrow(/was released/);
    expect(() => a.table.publishedMasks()).toThrow(IpirSpError);
    b.table.release();
    expect(ipir.tableCount()).toBe(before);
    wa.free();
    wb.free();
  });
});
