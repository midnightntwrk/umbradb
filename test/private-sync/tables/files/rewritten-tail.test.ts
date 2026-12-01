import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMPTY_CONTENT_HASH, RewrittenTailFile } from "../../../../src/private-sync/tables/files/index.js";
import { countingMeter, join2, seeded, sha256, tempDir } from "./helpers.js";

/** The file whose tail is rewritten back to a stable mark: `spends`. */

let temp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  temp = await tempDir();
});
afterEach(async () => {
  await temp.remove();
});

const onDisk = async (name: string) => new Uint8Array(await readFile(join(temp.dir, name)));

describe("RewrittenTailFile", () => {
  it("starts empty at no height, its mark 0", async () => {
    const file = await RewrittenTailFile.open(temp.dir, "spends");
    expect([file.kind, file.height, file.size, file.mark, file.contentHash, file.states]).toEqual(["rewritten-tail", undefined, 0, 0, EMPTY_CONTENT_HASH, []]);
    await file.close();
  });

  it("with the tail rewritten at every block and the mark moving forward at some, the content hash is SHA-256 of the whole file, and the bytes before the mark never change on disk", async () => {
    const random = seeded(29);
    const file = await RewrittenTailFile.open(temp.dir, "spends");
    let stable: Uint8Array = new Uint8Array(0);
    for (let height = 1; height <= 80; height += 1) {
      const closed = random.next() < 0.25 ? random.bytes(random.int(1, 120)) : new Uint8Array(0);
      const tail = random.bytes(random.int(0, 90));
      const state = await file.rewriteTail(height, join2(closed, tail), stable.byteLength + closed.byteLength);
      stable = join2(stable, closed);
      const whole = join2(stable, tail);
      expect(state).toEqual({ height, size: whole.byteLength, contentHash: sha256(whole) });
      expect([file.mark, file.size, file.contentHash]).toEqual([stable.byteLength, whole.byteLength, sha256(whole)]);
      expect(await onDisk("spends")).toEqual(stable);
      expect(await file.read(0, whole.byteLength)).toEqual(whole);
      const start = random.int(0, whole.byteLength);
      const end = random.int(start, whole.byteLength);
      expect(await file.read(start, end)).toEqual(whole.subarray(start, end));
    }
    await file.close();
  });

  it("refuses a mark moved backwards or past the new end, and stays writable", async () => {
    const file = await RewrittenTailFile.open(temp.dir, "spends");
    await file.rewriteTail(1, Uint8Array.of(1, 2, 3, 4, 5), 4);
    await expect(file.rewriteTail(2, Uint8Array.of(9), 3)).rejects.toMatchObject({ code: "mark-backwards" });
    await expect(file.rewriteTail(2, Uint8Array.of(9), 6)).rejects.toThrow(/new mark 6 is past its new end 5/);
    await expect(file.rewriteTail(2, Uint8Array.of(9), 4.5)).rejects.toThrow(RangeError);
    await expect(file.rewriteTail(2, "x" as unknown as Uint8Array)).rejects.toThrow(TypeError);
    expect(await file.rewriteTail(2, Uint8Array.of(9))).toEqual({ height: 2, size: 5, contentHash: sha256(Uint8Array.of(1, 2, 3, 4, 9)) });
    expect(file.mark).toBe(4);
    await file.close();
  });

  it("hashes only the bytes from the old mark: the tail when the mark stays, nothing when nothing changed", async () => {
    const meter = countingMeter();
    const file = await RewrittenTailFile.open(temp.dir, "spends", { meter });
    await file.rewriteTail(1, new Uint8Array(1_000), 1_000);
    let before = meter.bytes;
    const tail = seeded(5).bytes(37);
    await file.rewriteTail(2, tail);
    expect(meter.bytes - before).toBe(37);
    before = meter.bytes;
    await file.rewriteTail(3, join2(new Uint8Array(50), new Uint8Array(20)), 1_050);
    expect(meter.bytes - before).toBe(70);
    before = meter.bytes;
    const contentHash = file.contentHash;
    const state = await file.rewriteTail(4, new Uint8Array(20));
    expect([meter.bytes - before, state.contentHash, file.height]).toEqual([0, contentHash, 4]);
    await file.close();
  });

  it("reads a range across the mark, from the stable part and the tail", async () => {
    const file = await RewrittenTailFile.open(temp.dir, "spends");
    await file.rewriteTail(1, Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7), 5);
    expect([...(await file.read(3, 7))]).toEqual([3, 4, 5, 6]);
    expect([...(await file.read(0, 5))]).toEqual([0, 1, 2, 3, 4]);
    expect([...(await file.read(5, 8))]).toEqual([5, 6, 7]);
    expect([...(await file.read(6, 6))]).toEqual([]);
    await file.close();
  });

  it("serves every height of the window whose bytes are the current ones", async () => {
    const file = await RewrittenTailFile.open(temp.dir, "spends");
    await file.rewriteTail(9, Uint8Array.of(1, 2, 3), 1);
    await file.rewriteTail(10, Uint8Array.of(5, 6));
    await file.rewriteTail(11, Uint8Array.of(5, 6));
    await file.rewriteTail(12, Uint8Array.of(5, 6), 2);
    const contentHash = sha256(Uint8Array.of(1, 5, 6));
    for (const height of [10, 11, 12]) {
      const snapshot = file.snapshotAt(height);
      expect(snapshot).toMatchObject({ height, size: 3, contentHash });
      expect([...((await snapshot?.read(0, 3)) as Uint8Array)]).toEqual([1, 5, 6]);
    }
    expect(file.snapshotAt(9)).toBeUndefined();
    await file.close();
  });

  it("keeps the last 20 states, and serves the current height only when every height changed it", async () => {
    const file = await RewrittenTailFile.open(temp.dir, "spends");
    for (let height = 1; height <= 22; height += 1) await file.rewriteTail(height, Uint8Array.of(height));
    expect(file.states.map((state) => state.height)).toEqual(Array.from({ length: 20 }, (_, index) => index + 3));
    expect(file.stateAt(10)).toEqual({ height: 10, size: 1, contentHash: sha256(Uint8Array.of(10)) });
    expect(file.snapshotAt(10)).toBeUndefined();
    expect(file.snapshotAt(22)).toMatchObject({ height: 22, size: 1, contentHash: sha256(Uint8Array.of(22)) });
    await file.close();
  });

  it("opens what it wrote: the same height, mark, size, content hash and bytes, hashing the file once", async () => {
    const first = await RewrittenTailFile.open(temp.dir, "spends");
    await first.rewriteTail(7, Uint8Array.of(1, 2, 3, 4, 5, 6), 4);
    await first.rewriteTail(8, Uint8Array.of(5, 6, 7), 4);
    await first.close();
    const meter = countingMeter();
    const again = await RewrittenTailFile.open(temp.dir, "spends", { meter });
    expect([again.height, again.mark, again.size, again.contentHash, meter.bytes]).toEqual([8, 4, 7, sha256(Uint8Array.of(1, 2, 3, 4, 5, 6, 7)), 7]);
    expect([...(await again.read(0, 7))]).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(again.states).toEqual([{ height: 8, size: 7, contentHash: again.contentHash }]);
    await again.close();
    await again.close();
    await expect(again.rewriteTail(9, Uint8Array.of(1))).rejects.toMatchObject({ code: "closed" });
  });
});
