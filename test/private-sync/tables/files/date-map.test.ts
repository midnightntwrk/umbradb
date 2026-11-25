import { describe, expect, it } from "vitest";
import {
  DATE_MAP_T0_BYTES,
  DAY_SECONDS,
  type DateMap,
  dateMapDay,
  dateMapPointer,
  DateMapWriter,
  decodeDateMap,
  encodeLeb128,
} from "../../../../src/private-sync/tables/files/index.js";
import { type ChainBlock, generatedChain, scanPointers, writeDateMap } from "./date-map-chain.js";

/** The date map's writer and reader on chains made for the purpose. */

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** A small chain worked by hand: T0 = 1,000 (not a day's start), so day j starts at 1,000 + 86,400 j. */
const SMALL: readonly ChainBlock[] = [
  { height: 0, time: 1_000, before: [0, 0] }, // T0 and day 0: 0, 0
  { height: 1, time: 50_000, before: [3, 1] },
  { height: 2, time: 87_399, before: [4, 2] }, // one second before day 1
  { height: 3, time: 87_400, before: [5, 2] }, // exactly at day 1: 5, 2
  { height: 4, time: 87_401, before: [9, 2] },
  { height: 5, time: 260_205, before: [12, 300] }, // day 2 has no block: day 2 grows by 7, 298; day 3 by 0, 0
  { height: 6, time: 260_300, before: [12, 300] }, // counters that do not grow
];

describe("the date map, written", () => {
  it("is T0 as u64 little-endian, then per day the counters' growth as unsigned LEB128 pairs: a case worked by hand", () => {
    const writer = new DateMapWriter();
    expect([writer.t0, writer.days]).toEqual([undefined, 0]);
    const parts = SMALL.map((block) => hex(writer.block(block.time, block.before)));
    expect(parts).toEqual(["e8030000000000000000", "", "", "0502", "", "07aa020000", ""]);
    expect([writer.t0, writer.days]).toEqual([1_000, 4]);
    const map = decodeDateMap(writeDateMap(SMALL));
    expect(map).toEqual({ t0: 1_000, pointers: [[0, 0], [5, 2], [12, 300], [12, 300]] });
    expect(map.pointers).toEqual(scanPointers(SMALL));
  });

  it("gives, on generated chains, the pointers a direct scan of the blocks finds", () => {
    for (let seed = 1; seed <= 40; seed += 1) {
      const blocks = generatedChain(seed, 400);
      const bytes = writeDateMap(blocks);
      const map = decodeDateMap(bytes);
      expect(map.t0).toBe(blocks[0]?.time);
      expect(map.pointers).toEqual(scanPointers(blocks));
      expect(writeDateMap(blocks)).toEqual(bytes);
    }
  });

  it("continued from its bytes after a start, writes what one writer would have", () => {
    for (let seed = 50; seed <= 60; seed += 1) {
      const blocks = generatedChain(seed, 300);
      const whole = writeDateMap(blocks);
      for (const cut of [1, 2, 77, 150, 299]) {
        const first = writeDateMap(blocks.slice(0, cut));
        const rest = writeDateMap(blocks.slice(cut), DateMapWriter.resume(first));
        expect(Uint8Array.from([...first, ...rest])).toEqual(whole);
      }
    }
    const fresh = DateMapWriter.resume(new Uint8Array(0));
    expect([fresh.t0, fresh.days]).toEqual([undefined, 0]);
  });

  it("refuses a block whose counters went down, or whose time or counters are not whole numbers", () => {
    const writer = new DateMapWriter();
    writer.block(1_000, [5, 5]);
    expect(() => writer.block(1_006, [4, 5])).toThrow(/below the last block's/);
    expect(() => writer.block(1_006, [5, 4])).toThrow(/below the last block's/);
    expect(() => writer.block(1_006.5, [5, 5])).toThrow(RangeError);
    expect(() => writer.block(-1, [5, 5])).toThrow(RangeError);
    expect(() => writer.block(1_006, [5, -1])).toThrow(RangeError);
    expect(() => writer.block(1_006, [5] as never)).toThrow(TypeError);
    expect(writer.block(1_006, [5, 5])).toEqual(new Uint8Array(0));
  });

  it("writes a pair of zeros for each day with no block, so a pair's index stays its day", () => {
    const writer = new DateMapWriter();
    writer.block(0, [0, 0]);
    expect(hex(writer.block(10 * DAY_SECONDS, [128, 1]))).toBe(`800101${"0000".repeat(9)}`);
    expect(writer.days).toBe(11);
  });
});

describe("the date map, read", () => {
  const map: DateMap = decodeDateMap(writeDateMap(SMALL));

  it("gives a date's day within 0 and the last day, and its pointer", () => {
    const cases: [number, number][] = [
      [0, 0],
      [999, 0],
      [1_000, 0],
      [87_399, 0],
      [87_400, 1],
      [173_800, 2],
      [260_199, 2],
      [260_200, 3],
      [10 ** 9, 3],
    ];
    for (const [date, day] of cases) {
      expect(dateMapDay(map, date)).toBe(day);
      expect(dateMapPointer(map, date)).toEqual(map.pointers[day]);
    }
    expect(() => dateMapDay(map, 1.5)).toThrow(RangeError);
  });

  it("refuses a map cut inside T0 or a pair, and reads one cut between pairs as fewer days", () => {
    const bytes = writeDateMap(SMALL);
    expect(bytes.byteLength).toBe(17);
    const boundaries = [10, 12, 15];
    for (let length = 0; length < bytes.byteLength; length += 1) {
      const cut = bytes.subarray(0, length);
      if (boundaries.includes(length)) expect(decodeDateMap(cut).pointers).toEqual(map.pointers.slice(0, boundaries.indexOf(length) + 1));
      else expect(() => decodeDateMap(cut)).toThrow(RangeError);
    }
    expect(decodeDateMap(bytes)).toEqual(map);
  });

  it("refuses a T0 or a pointer past 2^53, an over-long integer, and what is not bytes", () => {
    const t0 = (value: bigint) => {
      const bytes = new Uint8Array(DATE_MAP_T0_BYTES);
      new DataView(bytes.buffer).setBigUint64(0, value, true);
      return bytes;
    };
    expect(() => decodeDateMap(Uint8Array.from([...t0(2n ** 53n), 0, 0]))).toThrow(/T0 is past 2\^53/);
    const big = [...encodeLeb128(2 ** 53 - 1)];
    expect(decodeDateMap(Uint8Array.from([...t0(5n), ...big, 0])).pointers).toEqual([[2 ** 53 - 1, 0]]);
    expect(() => decodeDateMap(Uint8Array.from([...t0(5n), ...big, 0, 1, 0]))).toThrow(/pointer 1 is past 2\^53/);
    expect(() => decodeDateMap(Uint8Array.from([...t0(5n), 0, ...big, 0, 1]))).toThrow(/pointer 1 is past 2\^53/);
    expect(() => decodeDateMap(Uint8Array.from([...t0(5n), 0x80, 0x00, 0]))).toThrow(/longer than its shortest form/);
    expect(() => decodeDateMap([1, 2] as never)).toThrow(TypeError);
  });
});
