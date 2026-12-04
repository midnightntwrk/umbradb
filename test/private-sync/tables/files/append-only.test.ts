import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppendOnlyFile, EMPTY_CONTENT_HASH, type FileIo, nodeFileIo, WINDOW_HEIGHTS } from "../../../../src/private-sync/tables/files/index.js";
import { countingMeter, join2, seeded, sha256, tempDir } from "./helpers.js";

/** The append-only file: `commitments`, `nullifiers`, the group roots, `first-coins`, `spends-chunks`, `date-map`. */

let temp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  temp = await tempDir();
});
afterEach(async () => {
  await temp.remove();
});

describe("AppendOnlyFile", () => {
  it("starts empty at no height, its content hash the SHA-256 of no bytes", async () => {
    const file = await AppendOnlyFile.open(temp.dir, "commitments");
    expect([file.name, file.kind, file.contentType, file.height, file.size, file.contentHash, file.states]).toEqual([
      "commitments",
      "append-only",
      "application/octet-stream",
      undefined,
      0,
      EMPTY_CONTENT_HASH,
      [],
    ]);
    expect(file.snapshot()).toMatchObject({ height: undefined, size: 0, contentHash: EMPTY_CONTENT_HASH });
    expect([...(await file.read(0, 0))]).toEqual([]);
    await file.close();
  });

  it("after each of many appends of random sizes, empty ones among them, the content hash is SHA-256 of the whole file, the size the sum, and any range reads back", async () => {
    const random = seeded(17);
    const file = await AppendOnlyFile.open(temp.dir, "commitments");
    let all: Uint8Array = new Uint8Array(0);
    for (let height = 100; height < 160; height += 1) {
      const added = random.bytes(random.next() < 0.2 ? 0 : random.int(1, 200));
      const state = await file.append(height, added);
      all = join2(all, added);
      expect(state).toEqual({ height, size: all.byteLength, contentHash: sha256(all) });
      expect([file.height, file.size, file.contentHash]).toEqual([height, all.byteLength, sha256(all)]);
      expect(new Uint8Array(await readFile(join(temp.dir, "commitments")))).toEqual(all);
      for (let check = 0; check < 5; check += 1) {
        const start = random.int(0, all.byteLength);
        const end = random.int(start, all.byteLength);
        expect(await file.read(start, end)).toEqual(all.subarray(start, end));
      }
    }
    await file.close();
  });

  it("keeps the size and content hash of the last 20 heights and drops older ones; a prefix at an older height is that height's bytes", async () => {
    const random = seeded(3);
    const file = await AppendOnlyFile.open(temp.dir, "nullifiers");
    const prefixes = new Map<number, Uint8Array>();
    let all: Uint8Array = new Uint8Array(0);
    for (let height = 1; height <= 30; height += 1) {
      all = join2(all, random.bytes(random.int(0, 12) * 4));
      await file.append(height, all.subarray(file.size));
      prefixes.set(height, all);
    }
    expect(WINDOW_HEIGHTS).toBe(20);
    expect(file.states.map((state) => state.height)).toEqual(Array.from({ length: 20 }, (_, index) => index + 11));
    expect(file.stateAt(10)).toBeUndefined();
    expect(file.snapshotAt(10)).toBeUndefined();
    for (let height = 11; height <= 30; height += 1) {
      const bytes = prefixes.get(height) as Uint8Array;
      expect(file.stateAt(height)).toEqual({ height, size: bytes.byteLength, contentHash: sha256(bytes) });
      const snapshot = file.snapshotAt(height);
      expect(snapshot).toMatchObject({ height, size: bytes.byteLength, contentHash: sha256(bytes) });
      const read = await snapshot?.read(0, bytes.byteLength);
      expect(read).toEqual(bytes);
      expect(sha256(read as Uint8Array)).toBe(snapshot?.contentHash);
    }
    await file.close();
  });

  it("hashes only the bytes a block adds", async () => {
    const meter = countingMeter();
    const file = await AppendOnlyFile.open(temp.dir, "commitments", { meter });
    await file.append(1, new Uint8Array(36_000));
    const before = meter.bytes;
    await file.append(2, new Uint8Array(72));
    expect(meter.bytes - before).toBe(72);
    await file.append(3, new Uint8Array(0));
    expect(meter.bytes - before).toBe(72);
    await file.close();
  });

  it("opens what it wrote: the same height, size, content hash and bytes, its window that one height", async () => {
    const first = await AppendOnlyFile.open(temp.dir, "first-coins", { contentType: "application/x-test" });
    await first.append(5, Uint8Array.of(1, 2, 3, 4));
    await first.append(6, Uint8Array.of(5, 6, 7, 8));
    await first.close();
    const meter = countingMeter();
    const again = await AppendOnlyFile.open(temp.dir, "first-coins", { meter, windowHeights: 3 });
    expect([again.contentType, again.height, again.size, again.contentHash]).toEqual(["application/octet-stream", 6, 8, sha256(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8))]);
    expect(meter.bytes).toBe(8);
    expect(again.states).toEqual([{ height: 6, size: 8, contentHash: again.contentHash }]);
    expect([...(await again.read(2, 6))]).toEqual([3, 4, 5, 6]);
    for (let height = 7; height <= 10; height += 1) await again.append(height, Uint8Array.of(height));
    expect(again.states.map((state) => state.height)).toEqual([8, 9, 10]);
    await again.close();
  });

  it("refuses a height not above the current one, bytes that are not a Uint8Array, a read outside the file, and any use once closed", async () => {
    const file = await AppendOnlyFile.open(temp.dir, "date-map");
    await file.append(10, Uint8Array.of(1, 2));
    await expect(file.append(10, Uint8Array.of(3))).rejects.toMatchObject({ code: "height-order" });
    await expect(file.append(9, Uint8Array.of(3))).rejects.toMatchObject({ code: "height-order" });
    await expect(file.append(11, [3] as unknown as Uint8Array)).rejects.toThrow(TypeError);
    await expect(file.read(0, 3)).rejects.toThrow(RangeError);
    await expect(file.read(2, 1)).rejects.toThrow(RangeError);
    expect((await file.append(11, Uint8Array.of(3))).size).toBe(3);
    const snapshot = file.snapshot();
    await file.close();
    await file.close();
    await expect(file.append(12, Uint8Array.of(4))).rejects.toMatchObject({ code: "closed" });
    await expect(snapshot.read(0, 1)).rejects.toMatchObject({ code: "closed" });
  });

  it("a close during an append waits for it: the append ends, and the file opened again holds it", async () => {
    let release: () => void = () => {};
    let gate: Promise<void> | undefined;
    let held = 0;
    const io: FileIo = {
      ...nodeFileIo,
      open: async (path, mode) => {
        const file = await nodeFileIo.open(path, mode);
        return {
          ...file,
          write: async (position, bytes) => {
            if (gate !== undefined && path.endsWith("commitments")) {
              held += 1;
              await gate;
            }
            return file.write(position, bytes);
          },
        };
      },
    };
    const file = await AppendOnlyFile.open(temp.dir, "commitments", { io });
    gate = new Promise<void>((done) => (release = done));
    const appending = file.append(1, Uint8Array.of(1, 2, 3));
    for (let turn = 0; held === 0; turn += 1) {
      if (turn > 1_000) throw new Error("the append's write was not held");
      await new Promise((done) => setImmediate(done));
    }
    const closing = file.close();
    await expect(file.append(2, Uint8Array.of(4))).rejects.toMatchObject({ code: "closed" });
    gate = undefined;
    release();
    expect(await appending).toEqual({ height: 1, size: 3, contentHash: sha256(Uint8Array.of(1, 2, 3)) });
    await closing;
    const again = await AppendOnlyFile.open(temp.dir, "commitments");
    expect([again.height, [...(await again.read(0, 3))]]).toEqual([1, [1, 2, 3]]);
    await again.close();
  });

  it("refuses a name that is not a route's file name", async () => {
    await expect(AppendOnlyFile.open(temp.dir, "../commitments")).rejects.toThrow(TypeError);
  });
});
