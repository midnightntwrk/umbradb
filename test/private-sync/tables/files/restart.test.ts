import { appendFile, readFile, truncate, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppendOnlyFile,
  type FileIo,
  type FileState,
  InPlaceFile,
  type PublicFile,
  recordPath,
  RewrittenTailFile,
} from "../../../../src/private-sync/tables/files/index.js";
import { failingIo, seeded, sha256, tempDir } from "./helpers.js";

/**
 * A start after a crash: every step of a block's write is failed in turn (a failing write leaves half its bytes), the
 * file is opened again, and it holds the state before the block or, once the record was renamed, the state after it,
 * never anything else; with blocks that added nothing between the two changes too, which write nothing, so the state
 * before is the last change's. Then data changed behind the file's back: longer is cut back, shorter or different
 * refused.
 */

let temp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  temp = await tempDir();
});
afterEach(async () => {
  await temp.remove();
});

const random = seeded(7);
const A = random.bytes(40);
const B = random.bytes(24);
const C = random.bytes(52);

/**
 * A file of one class, the two blocks written before the crash (heights 1 and 2), a block that adds nothing, the block
 * the crash cuts, and the bytes of each state.
 */
interface Scenario {
  readonly title: string;
  readonly name: string;
  open(dir: string, io?: FileIo): Promise<PublicFile>;
  before(file: PublicFile): Promise<void>;
  /** A block that adds nothing at `height`. */
  nothing(file: PublicFile, height: number): Promise<FileState>;
  next(file: PublicFile, height: number): Promise<FileState>;
  /** A block after the state the start found. */
  after(file: PublicFile, height: number): Promise<FileState>;
  readonly old: Uint8Array;
  readonly new: Uint8Array;
}

const concat = (...parts: Uint8Array[]): Uint8Array => Uint8Array.from(parts.flatMap((part) => [...part]));
const appendOnly = (file: PublicFile) => file as AppendOnlyFile;
const tail = (file: PublicFile) => file as RewrittenTailFile;
const inPlace = (file: PublicFile) => file as InPlaceFile;

const SCENARIOS: readonly Scenario[] = [
  {
    title: "append-only",
    name: "commitments",
    open: (dir, io) => AppendOnlyFile.open(dir, "commitments", io === undefined ? {} : { io }),
    async before(file) {
      await appendOnly(file).append(1, A);
      await appendOnly(file).append(2, B);
    },
    nothing: (file, height) => appendOnly(file).append(height, new Uint8Array(0)),
    next: (file, height) => appendOnly(file).append(height, C),
    after: (file, height) => appendOnly(file).append(height, Uint8Array.of(1)),
    old: concat(A, B),
    new: concat(A, B, C),
  },
  {
    title: "rewritten tail, the mark moving forward",
    name: "spends",
    open: (dir, io) => RewrittenTailFile.open(dir, "spends", io === undefined ? {} : { io }),
    async before(file) {
      await tail(file).rewriteTail(1, A, 30);
      await tail(file).rewriteTail(2, B);
    },
    nothing: (file, height) => tail(file).rewriteTail(height, B),
    next: (file, height) => tail(file).rewriteTail(height, C, 30 + 40),
    after: (file, height) => tail(file).rewriteTail(height, Uint8Array.of(1)),
    old: concat(A.subarray(0, 30), B),
    new: concat(A.subarray(0, 30), C),
  },
  {
    title: "rewritten tail, the mark staying",
    name: "spends",
    open: (dir, io) => RewrittenTailFile.open(dir, "spends", io === undefined ? {} : { io }),
    async before(file) {
      await tail(file).rewriteTail(1, A, 30);
      await tail(file).rewriteTail(2, B);
    },
    nothing: (file, height) => tail(file).rewriteTail(height, B),
    next: (file, height) => tail(file).rewriteTail(height, C),
    after: (file, height) => tail(file).rewriteTail(height, Uint8Array.of(1)),
    old: concat(A.subarray(0, 30), B),
    new: concat(A.subarray(0, 30), C),
  },
  {
    title: "in place",
    name: "generation-paths",
    open: (dir, io) => InPlaceFile.open(dir, "generation-paths", io === undefined ? {} : { io }),
    async before(file) {
      await inPlace(file).write(1, [{ offset: 0, bytes: A }]);
      await inPlace(file).write(2, [{ offset: 8, bytes: B }]);
    },
    nothing: (file, height) => inPlace(file).write(height, []),
    next: (file, height) => inPlace(file).write(height, [{ offset: 4, bytes: Uint8Array.of(9, 9, 9, 9) }, { offset: 40, bytes: C }]),
    after: (file, height) => inPlace(file).write(height, [{ offset: 0, bytes: Uint8Array.of(1) }]),
    old: concat(A.subarray(0, 8), B, A.subarray(32)),
    new: concat(A.subarray(0, 4), Uint8Array.of(9, 9, 9, 9), B, A.subarray(32, 40), C),
  },
];

async function expectState(file: PublicFile, height: number, bytes: Uint8Array): Promise<void> {
  expect([file.height, file.size, file.contentHash]).toEqual([height, bytes.byteLength, sha256(bytes)]);
  expect(await file.read(0, file.size)).toEqual(bytes);
}

/** Each scenario with no block between the two changes, and with three blocks that add nothing between them. */
const RUNS = SCENARIOS.flatMap((scenario) => [0, 3].map((empty) => ({ ...scenario, empty })));

describe.each(RUNS)("a start after a crash at each step of a block's write: $title, $empty blocks adding nothing before it", (scenario) => {
  const { empty } = scenario;
  /** Height 2, then the blocks that add nothing. */
  async function upTo(file: PublicFile): Promise<void> {
    await scenario.before(file);
    for (let height = 3; height < 3 + empty; height += 1) await scenario.nothing(file, height);
  }
  const cut = 3 + empty;

  it("finds the state before the block, or after it once the record is renamed; it is then written again", async () => {
    const count = failingIo();
    const counted = await scenario.open(join(temp.dir, "count"), count);
    await upTo(counted);
    const start = count.steps;
    await scenario.next(counted, cut);
    await expectState(counted, cut, scenario.new);
    await counted.close();
    const steps = count.steps - start;
    expect(steps).toBeGreaterThanOrEqual(6);

    const failed: string[] = [];
    for (let step = 1; step <= steps; step += 1) {
      const dir = join(temp.dir, `step-${step}`);
      const io = failingIo();
      const file = await scenario.open(dir, io);
      await upTo(file);
      io.failAt = io.steps + step;
      await expect(scenario.next(file, cut)).rejects.toThrow(/injected failure/);
      failed.push(io.failed as string);
      await expectState(file, cut - 1, scenario.old);
      await expect(scenario.after(file, cut + 1)).rejects.toMatchObject({ code: "broken" });
      await file.close();

      // The record is the last change's: height 2 before the block, the block's own once renamed.
      const again = await scenario.open(dir);
      const renamed = io.failed === "directory sync";
      await expectState(again, renamed ? cut : 2, renamed ? scenario.new : scenario.old);
      const state = await scenario.after(again, cut + 1);
      expect(state.contentHash).toBe(sha256(await again.read(0, again.size)));
      await again.close();
    }
    expect(failed.at(-1)).toBe("directory sync");
    expect(failed).toContain("rename");
    expect(failed.filter((what) => what === "write").length).toBeGreaterThanOrEqual(1);
  });

  it("a stop among the blocks that added nothing starts into the last change; given again, they and the next block end as a run with no stop", async () => {
    const whole = await scenario.open(join(temp.dir, "whole"));
    await upTo(whole);
    const ended = await scenario.next(whole, cut);
    await whole.close();

    const dir = join(temp.dir, "stopped");
    const stopped = await scenario.open(dir);
    await upTo(stopped);
    await stopped.close();
    const again = await scenario.open(dir);
    await expectState(again, 2, scenario.old);
    for (let height = 3; height < cut; height += 1) await scenario.nothing(again, height);
    expect(await scenario.next(again, cut)).toEqual(ended);
    await expectState(again, cut, scenario.new);
    await again.close();
  });
});

describe("data changed behind a file's back", () => {
  const codeOf = async (open: Promise<PublicFile>): Promise<string> => {
    try {
      await (await open).close();
      return "opened";
    } catch (error) {
      return (error as { code?: string }).code ?? String(error);
    }
  };
  const slotOf = async (name: string): Promise<number> => JSON.parse(await readFile(recordPath(temp.dir, name), "utf8")).slot;

  it("append-only: longer is cut back, shorter or a changed byte refused, data without a record refused", async () => {
    const path = join(temp.dir, "commitments");
    const file = await AppendOnlyFile.open(temp.dir, "commitments");
    await file.append(1, A);
    await file.close();
    await appendFile(path, Uint8Array.of(1, 2, 3));
    const cut = await AppendOnlyFile.open(temp.dir, "commitments");
    await expectState(cut, 1, A);
    await cut.close();
    expect((await readFile(path)).byteLength).toBe(A.byteLength);
    await truncate(path, A.byteLength - 1);
    expect(await codeOf(AppendOnlyFile.open(temp.dir, "commitments"))).toBe("short");
    await writeFile(path, concat(A.subarray(0, 39), Uint8Array.of(A[39] as number ^ 1)));
    expect(await codeOf(AppendOnlyFile.open(temp.dir, "commitments"))).toBe("damaged");
    await unlink(recordPath(temp.dir, "commitments"));
    expect(await codeOf(AppendOnlyFile.open(temp.dir, "commitments"))).toBe("unknown-file");
    await writeFile(recordPath(temp.dir, "commitments"), "{}");
    expect(await codeOf(AppendOnlyFile.open(temp.dir, "commitments"))).toBe("bad-record");
  });

  it("a start refused for a record its data does not match cuts nothing: the bytes past the record stay", async () => {
    // Append-only: 64 bytes whose record says 40, one byte of the first 40 changed.
    const path = join(temp.dir, "commitments");
    const file = await AppendOnlyFile.open(temp.dir, "commitments");
    await file.append(1, A);
    await file.close();
    const damaged = concat(Uint8Array.of(A[0] as number ^ 1), A.subarray(1), B);
    await writeFile(path, damaged);
    expect(await codeOf(AppendOnlyFile.open(temp.dir, "commitments"))).toBe("damaged");
    expect(new Uint8Array(await readFile(path))).toEqual(damaged);
    // Rewritten tail: a stable part past the mark, one byte under the mark changed.
    const spends = join(temp.dir, "spends");
    const tailFile = await RewrittenTailFile.open(temp.dir, "spends");
    await tailFile.rewriteTail(1, A, 30);
    await tailFile.close();
    const stable = concat(A.subarray(0, 29), Uint8Array.of(A[29] as number ^ 1), C);
    await writeFile(spends, stable);
    expect(await codeOf(RewrittenTailFile.open(temp.dir, "spends"))).toBe("damaged");
    expect(new Uint8Array(await readFile(spends))).toEqual(stable);
  });

  it("rewritten tail: a longer stable part is cut back and the other slot ignored; a shorter part, a tail of another length, or a changed byte refused", async () => {
    const path = join(temp.dir, "spends");
    const file = await RewrittenTailFile.open(temp.dir, "spends");
    await file.rewriteTail(1, A, 30);
    await file.close();
    const live = join(temp.dir, `spends.tail-${await slotOf("spends")}`);
    const other = join(temp.dir, `spends.tail-${1 - (await slotOf("spends"))}`);
    await appendFile(path, Uint8Array.of(7, 7));
    await writeFile(other, Uint8Array.of(1, 2, 3));
    const cut = await RewrittenTailFile.open(temp.dir, "spends");
    await expectState(cut, 1, A);
    await cut.close();
    expect((await readFile(path)).byteLength).toBe(30);
    await writeFile(live, A.subarray(30, 39));
    expect(await codeOf(RewrittenTailFile.open(temp.dir, "spends"))).toBe("short");
    await writeFile(live, concat(A.subarray(30), Uint8Array.of(0)));
    expect(await codeOf(RewrittenTailFile.open(temp.dir, "spends"))).toBe("damaged");
    await writeFile(live, concat(A.subarray(30, 39), Uint8Array.of(A[39] as number ^ 1)));
    expect(await codeOf(RewrittenTailFile.open(temp.dir, "spends"))).toBe("damaged");
    await writeFile(live, A.subarray(30));
    await truncate(path, 29);
    expect(await codeOf(RewrittenTailFile.open(temp.dir, "spends"))).toBe("short");
    await unlink(recordPath(temp.dir, "spends"));
    expect(await codeOf(RewrittenTailFile.open(temp.dir, "spends"))).toBe("unknown-file");
  });

  it("in place: the other slot ignored; a slot of another length or a changed byte refused, slots without a record refused", async () => {
    const file = await InPlaceFile.open(temp.dir, "generation-paths");
    await file.write(1, [{ offset: 0, bytes: A }]);
    await file.close();
    const live = join(temp.dir, `generation-paths.${await slotOf("generation-paths")}`);
    await writeFile(join(temp.dir, `generation-paths.${1 - (await slotOf("generation-paths"))}`), Uint8Array.of(1));
    const ignored = await InPlaceFile.open(temp.dir, "generation-paths");
    await expectState(ignored, 1, A);
    await ignored.close();
    await writeFile(live, A.subarray(1));
    expect(await codeOf(InPlaceFile.open(temp.dir, "generation-paths"))).toBe("short");
    await writeFile(live, concat(A, Uint8Array.of(0)));
    expect(await codeOf(InPlaceFile.open(temp.dir, "generation-paths"))).toBe("damaged");
    await writeFile(live, concat(Uint8Array.of(A[0] as number ^ 1), A.subarray(1)));
    expect(await codeOf(InPlaceFile.open(temp.dir, "generation-paths"))).toBe("damaged");
    await unlink(recordPath(temp.dir, "generation-paths"));
    expect(await codeOf(InPlaceFile.open(temp.dir, "generation-paths"))).toBe("unknown-file");
  });
});
