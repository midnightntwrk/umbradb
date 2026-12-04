import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMPTY_CONTENT_HASH, InPlaceFile } from "../../../../src/private-sync/tables/files/index.js";
import { countingMeter, seeded, sha256, tempDir } from "./helpers.js";

/** The file changed in place: `generation-paths`. */

let temp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  temp = await tempDir();
});
afterEach(async () => {
  await temp.remove();
});

describe("InPlaceFile", () => {
  it("starts empty at no height", async () => {
    const file = await InPlaceFile.open(temp.dir, "generation-paths");
    expect([file.kind, file.height, file.size, file.contentHash, file.states]).toEqual(["in-place", undefined, 0, EMPTY_CONTENT_HASH, []]);
    await file.close();
  });

  it("after writes at random offsets, some growing the file, the content hash is SHA-256 of the whole file", async () => {
    const random = seeded(41);
    const meter = countingMeter();
    const file = await InPlaceFile.open(temp.dir, "generation-paths", { meter });
    let model = new Uint8Array(0);
    for (let height = 1; height <= 60; height += 1) {
      const edits = Array.from({ length: random.int(1, 4) }, () => {
        const grow = random.next() < 0.3;
        const offset = grow ? model.byteLength : random.int(0, model.byteLength);
        const bytes = random.bytes(random.int(1, 64));
        const next = new Uint8Array(Math.max(model.byteLength, offset + bytes.byteLength));
        next.set(model);
        next.set(bytes, offset);
        model = next;
        return { offset, bytes };
      });
      const before = meter.bytes;
      const state = await file.write(height, edits);
      expect(state).toEqual({ height, size: model.byteLength, contentHash: sha256(model) });
      expect(meter.bytes - before).toBe(model.byteLength);
      expect(await file.read(0, model.byteLength)).toEqual(model);
    }
    await file.close();
  });

  it("keeps the content hash without hashing at a block that changes no byte, or has no edit", async () => {
    const meter = countingMeter();
    const file = await InPlaceFile.open(temp.dir, "generation-paths", { meter });
    await file.write(1, [{ offset: 0, bytes: Uint8Array.of(1, 2, 3, 4) }]);
    const { contentHash } = file;
    const before = meter.bytes;
    expect(await file.write(2, [])).toEqual({ height: 2, size: 4, contentHash });
    expect(await file.write(3, [{ offset: 1, bytes: Uint8Array.of(2, 3) }])).toEqual({ height: 3, size: 4, contentHash });
    expect(await file.write(4, [{ offset: 1, bytes: Uint8Array.of(9) }, { offset: 1, bytes: Uint8Array.of(2) }])).toEqual({ height: 4, size: 4, contentHash });
    expect(meter.bytes).toBe(before);
    expect(file.states.map((state) => state.contentHash)).toEqual([contentHash, contentHash, contentHash, contentHash]);
    await file.close();
  });

  it("refuses an edit past the end, edits that are not an array, and stays writable", async () => {
    const file = await InPlaceFile.open(temp.dir, "generation-paths");
    await file.write(1, [{ offset: 0, bytes: Uint8Array.of(1, 2) }]);
    await expect(file.write(2, [{ offset: 3, bytes: Uint8Array.of(1) }])).rejects.toThrow(/an edit at 3 is past the end/);
    await expect(file.write(2, [{ offset: -1, bytes: Uint8Array.of(1) }])).rejects.toThrow(RangeError);
    await expect(file.write(2, [null as never])).rejects.toThrow(RangeError);
    await expect(file.write(2, { offset: 0 } as never)).rejects.toThrow(TypeError);
    await expect(file.write(2, [{ offset: 0, bytes: [1] as never }])).rejects.toThrow(TypeError);
    expect(await file.write(2, [{ offset: 2, bytes: Uint8Array.of(3) }])).toEqual({ height: 2, size: 3, contentHash: sha256(Uint8Array.of(1, 2, 3)) });
    await file.close();
  });

  it("serves every height of the window whose bytes are the current ones", async () => {
    const file = await InPlaceFile.open(temp.dir, "generation-paths");
    await file.write(9, [{ offset: 0, bytes: Uint8Array.of(1, 2) }]);
    await file.write(10, [{ offset: 0, bytes: Uint8Array.of(3, 4) }]);
    await file.write(11, []);
    await file.write(12, [{ offset: 1, bytes: Uint8Array.of(4) }]);
    const contentHash = sha256(Uint8Array.of(3, 4));
    for (const height of [10, 11, 12]) {
      const snapshot = file.snapshotAt(height);
      expect(snapshot).toMatchObject({ height, size: 2, contentHash });
      expect([...((await snapshot?.read(0, 2)) as Uint8Array)]).toEqual([3, 4]);
    }
    expect(file.snapshotAt(9)).toBeUndefined();
    expect(file.snapshotAt(13)).toBeUndefined();
    await file.close();
  });

  it("keeps the last 20 states, serves the current height only when every height changed it, and opens what it wrote", async () => {
    const file = await InPlaceFile.open(temp.dir, "generation-paths");
    for (let height = 1; height <= 21; height += 1) await file.write(height, [{ offset: 0, bytes: Uint8Array.of(height, height) }]);
    expect(file.states.map((state) => state.height)).toEqual(Array.from({ length: 20 }, (_, index) => index + 2));
    expect(file.snapshotAt(20)).toBeUndefined();
    expect(file.snapshotAt(21)).toMatchObject({ height: 21, size: 2 });
    await file.close();
    await file.close();
    await expect(file.write(22, [])).rejects.toMatchObject({ code: "closed" });
    const again = await InPlaceFile.open(temp.dir, "generation-paths");
    expect([again.height, again.size, again.contentHash, [...(await again.read(0, 2))]]).toEqual([21, 2, sha256(Uint8Array.of(21, 21)), [21, 21]]);
    await again.close();
  });
});
