import { DAY_SECONDS, type DateMapCounters, DateMapWriter } from "../../../../src/private-sync/tables/files/index.js";
import { seeded } from "./helpers.js";

/** A block as the date map writer is given it: its time in seconds and the module's two counters before it. */
export interface ChainBlock {
  readonly height: number;
  readonly time: number;
  readonly before: DateMapCounters;
}

/**
 * The pointers of `blocks` found by a direct scan, apart from the writer: for each day j up to the last block's, the
 * counters before the first block whose time is on or after T0 + 86,400 j, T0 being the first block's time.
 */
export function scanPointers(blocks: readonly ChainBlock[]): DateMapCounters[] {
  const t0 = (blocks[0] as ChainBlock).time;
  const lastDay = Math.max(...blocks.map((block) => Math.floor((block.time - t0) / DAY_SECONDS)));
  const pointers: DateMapCounters[] = [];
  for (let day = 0; day <= lastDay; day += 1) {
    const first = blocks.find((block) => block.time >= t0 + DAY_SECONDS * day) as ChainBlock;
    pointers.push(first.before);
  }
  return pointers;
}

/** The date map the writer makes of `blocks`, given one after another, each step committed once its bytes are taken. */
export function writeDateMap(blocks: readonly ChainBlock[], writer = new DateMapWriter()): Uint8Array {
  const parts = blocks.map((block) => {
    const step = writer.block(block.time, block.before);
    step.commit();
    return step.bytes;
  });
  return Uint8Array.from(parts.flatMap((part) => [...part]));
}

/**
 * A chain of `count` blocks from `seed`: blocks mostly 6 s apart, with gaps of hours and of several days, blocks
 * exactly at a day's start and one second before it, a first block not at midnight, and counters that often do not
 * grow.
 */
export function generatedChain(seed: number, count: number): ChainBlock[] {
  const random = seeded(seed);
  const t0 = 1_700_000_000 + random.int(1, 86_399);
  const blocks: ChainBlock[] = [];
  let time = t0;
  let before: [number, number] = [0, 0];
  for (let height = 0; height < count; height += 1) {
    blocks.push({ height, time, before: [...before] as const });
    before = [before[0] + (random.next() < 0.5 ? 0 : random.int(1, 300)), before[1] + (random.next() < 0.6 ? 0 : random.int(1, 40))];
    const day = Math.floor((time - t0) / DAY_SECONDS);
    const nextStart = t0 + DAY_SECONDS * (day + 1);
    const pick = random.next();
    if (pick < 0.15) time = nextStart;
    else if (pick < 0.25) time = Math.max(time + 1, nextStart - 1);
    else if (pick < 0.32) time += DAY_SECONDS * random.int(1, 4) + random.int(0, 3_600);
    else if (pick < 0.5) time += random.int(3_600, 40_000);
    else time += 6;
  }
  return blocks;
}
