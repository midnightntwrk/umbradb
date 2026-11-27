import { describe, expect, it } from "vitest";

import {
  blockMasksBytes,
  callSize,
  exchangeBytes,
  fullGroups,
  IPIR_SP_1,
  masksBytes,
  memoryBytes,
  namedTable,
  requestBytes,
  answerBytes,
  type Shape,
  tablesFor,
} from "../../../src/private-sync/tables/index.js";

/**
 * The design's size tables, each figure at the precision it is printed with: KB = 10^3 bytes, MB = 10^6, GB = 10^9.
 * The `commitments` table at 10 million records and at 100 million is the column-block-first rule's (16,384 × 30,720 and five
 * tables of 20,480 × 49,152), where the design printed the shapes measured with an earlier rule that let records
 * cross a column block's edge (14,336 × 34,816 and 18,432 × 53,248).
 * The nullifier table is a table of 33-byte records by the entry's position (120 a row of a block), by the rule; the
 * design's measured nullifier figures are of an earlier layout of that table, not this one.
 * A group table is at most 8 column blocks wide (4 groups a row), where the design printed the shapes of no width
 * limit: 10,240 × 16,384 at 10 million outputs (the same cells as 8,192 × 20,480, in 8 blocks instead of 10), and three
 * tables of 32,768 × 16,384 at 100 million (two of 16,384 × 49,152).
 */

const p = IPIR_SP_1;
const kb = (bytes: number, digits = 1): number => Number((bytes / 1e3).toFixed(digits));
const mb = (bytes: number, digits = 1): number => Number((bytes / 1e6).toFixed(digits));
const gb = (bytes: number, digits = 2): number => Number((bytes / 1e9).toFixed(digits));

const read = (outputs: number) => tablesFor(p, 98, outputs);
const nullifier = (outputs: number) => tablesFor(p, namedTable("mod-shielded", "nullifiers").recordBytes, outputs);
const group = (outputs: number) => tablesFor(p, 8192, Math.ceil(outputs / 256));
const shapeOf = (a: Shape): string => `${a.rows} × ${a.cols}`;
/** One call to a name of N tables: ⌈32 / N⌉ requests to each, both ways. */
const callBytes = (a: Shape & { tables: number }): number => {
  const call = callSize(p, a, a.tables);
  return call.up + call.down;
};

describe("sizes at 1 and 10 million outputs", () => {
  const row = (a: Shape & { tables: number }) => ({
    shape: shapeOf(a),
    tables: a.tables,
    request: kb(requestBytes(p, a.rows)),
    answer: kb(answerBytes(p, a.cols)),
    call: mb(32 * exchangeBytes(p, a)),
    masks: kb(masksBytes(p, a.cols), 0),
  });

  it("gives the read, nullifier and group tables", () => {
    expect(row(read(1e6))).toEqual({ shape: "4096 × 12288", tables: 1, request: 52.8, answer: 33.9, call: 2.8, masks: 89 });
    expect(row(read(1e7))).toEqual({ shape: "16384 × 30720", tables: 1, request: 128.0, answer: 84.5, call: 6.8, masks: 223 });
    expect(row(nullifier(1e6))).toEqual({ shape: "2048 × 10240", tables: 1, request: 40.2, answer: 28.2, call: 2.2, masks: 74 });
    expect(row(nullifier(1e7))).toEqual({ shape: "8192 × 22528", tables: 1, request: 77.9, answer: 62.0, call: 4.5, masks: 163 });
    expect(row(group(1e6))).toEqual({ shape: "2048 × 8192", tables: 1, request: 40.2, answer: 22.6, call: 2.0, masks: 59 });
    expect(row(group(1e7))).toEqual({ shape: "10240 × 16384", tables: 1, request: 90.4, answer: 45.1, call: 4.3, masks: 119 });
  });

  it("gives the cells of the three tables at 10 million, all under half the limit", () => {
    const cells = (a: Shape): number => a.rows * a.cols;
    expect(cells(read(1e7))).toBe(503_316_480);
    expect(cells(nullifier(1e7))).toBe(184_549_376);
    expect(cells(group(1e7))).toBe(167_772_160);
  });
});

describe("the layout C′: the group tables", () => {
  it("gives the shape, memory, bytes per spend, padded call and public group roots at 1, 2, 10 and 100 million", () => {
    const row = (outputs: number) => {
      const a = group(outputs);
      return {
        shape: shapeOf(a),
        tables: a.tables,
        memory: gb(memoryBytes(p, a, a.tables)),
        spend: kb(exchangeBytes(p, a), 0),
        call: mb(callBytes(a)),
        roots: fullGroups(outputs) * 32 >= 1e6 ? `${mb(fullGroups(outputs) * 32, 2)} MB` : `${kb(fullGroups(outputs) * 32, 0)} KB`,
      };
    };
    expect(row(1e6)).toEqual({ shape: "2048 × 8192", tables: 1, memory: 0.17, spend: 63, call: 2.0, roots: "125 KB" });
    expect(row(2e6)).toEqual({ shape: "4096 × 8192", tables: 1, memory: 0.2, spend: 75, call: 2.4, roots: "250 KB" });
    expect(row(1e7)).toEqual({ shape: "10240 × 16384", tables: 1, memory: 0.6, spend: 136, call: 4.3, roots: "1.25 MB" });
    // Three tables: a call is 11 requests to each, 33 in all.
    expect(row(1e8)).toEqual({ shape: "32768 × 16384", tables: 3, memory: 4.03, spend: 274, call: 9.0, roots: "12.5 MB" });
  });
});

describe("first coins by PIR", () => {
  it("gives the table, its memory, the masks once and one call up and down: today, 1 and 10 million", () => {
    const row = (records: number) => {
      const a = tablesFor(p, 64, records);
      const call = callSize(p, a);
      return { shape: shapeOf(a), memory: memoryBytes(p, a), masks: kb(masksBytes(p, a.cols), 0), up: mb(call.up, 2), down: mb(call.down, 2) };
    };
    expect(row(10_410)).toEqual({ shape: "2048 × 2048", memory: 41_988_608, masks: 15, up: 1.29, down: 0.18 });
    expect(mb(row(10_410).memory, 0)).toBe(42);
    expect(row(1e6)).toMatchObject({ shape: "4096 × 8192", masks: 59, up: 1.69, down: 0.72 });
    expect(mb(row(1e6).memory, 0)).toBe(202);
    expect(row(1e7)).toMatchObject({ shape: "12288 × 26624", masks: 193, up: 3.29, down: 2.35 });
    expect(gb(row(1e7).memory)).toBe(1.09);
  });

  it("gives one block's masks as 14,848 bytes, which the design also rounds as 14.9 KB with its file header", () => {
    expect(blockMasksBytes(p)).toBe(14_848);
    expect(kb(blockMasksBytes(p) + p.headerBytes)).toBe(14.9);
  });
});

describe("sizes and build times: memory and tables", () => {
  it("gives every table's memory, the totals, and the table counts at 100 million (5, 2, 3)", () => {
    const memory = (a: Shape & { tables: number }) => memoryBytes(p, a, a.tables);
    const row = (outputs: number) => {
      const [r, n, g] = [read(outputs), nullifier(outputs), group(outputs)];
      return { read: memory(r), nullifier: memory(n), group: memory(g), total: memory(r) + memory(n) + memory(g), tables: [r.tables, n.tables, g.tables] };
    };
    const at1e5 = row(1e5);
    expect([mb(at1e5.read, 0), mb(at1e5.nullifier, 0), mb(at1e5.group, 0), gb(at1e5.total)]).toEqual([84, 42, 84, 0.21]);
    const at1e6 = row(1e6);
    expect([gb(at1e6.read), gb(at1e6.nullifier), gb(at1e6.group), gb(at1e6.total)]).toEqual([0.3, 0.21, 0.17, 0.68]);
    const at2e6 = row(2e6);
    expect([gb(at2e6.read), gb(at2e6.nullifier), gb(at2e6.group), gb(at2e6.total)]).toEqual([0.47, 0.25, 0.2, 0.92]);
    const at1e7 = row(1e7);
    expect([gb(at1e7.read), gb(at1e7.nullifier), gb(at1e7.group), gb(at1e7.total)]).toEqual([1.51, 0.74, 0.6, 2.85]);
    const at1e8 = row(1e8);
    expect([gb(at1e8.read, 1), gb(at1e8.nullifier, 1), gb(at1e8.group, 1), gb(at1e8.total, 0)]).toEqual([14.1, 5.0, 4.0, 23]);
    expect(at1e8.tables).toEqual([5, 2, 3]);
    expect(shapeOf(read(1e8))).toBe("20480 × 49152");
  });

  it("gives a wallet's masks for the three tables: 5 blocks at 100,000 outputs, 34 at 10 million", () => {
    const blocks = (outputs: number) => [read(outputs), nullifier(outputs), group(outputs)].reduce((n, a) => n + a.cols / p.ring, 0);
    expect(blocks(1e5)).toBe(5);
    expect(kb(blocks(1e5) * blockMasksBytes(p), 0)).toBe(74);
    expect(blocks(1e7)).toBe(34);
    expect(kb(blocks(1e7) * blockMasksBytes(p), 0)).toBe(505);
  });
});
