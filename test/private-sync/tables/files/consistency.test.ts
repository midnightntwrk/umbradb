import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppendOnlyFile, InPlaceFile, RewrittenTailFile } from "../../../../src/private-sync/tables/files/index.js";
import { heldIo, seeded, sha256, tempDir } from "./helpers.js";

/**
 * A read running while a block's write lands gives the bytes of the state whose size and content hash it was given, never a
 * mix: the disk read is held until the next block is written, then let go.
 */

let temp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  temp = await tempDir();
});
afterEach(async () => {
  await temp.remove();
});

/** Waits until `io` holds a read. */
async function held(io: { waiting: number }): Promise<void> {
  for (let turn = 0; io.waiting === 0; turn += 1) {
    if (turn > 1_000) throw new Error("no read was held");
    await new Promise((done) => setImmediate(done));
  }
}

const random = seeded(11);
const bytes = (length: number) => random.bytes(length);

describe("a read while a block lands", () => {
  it("append-only: a snapshot keeps its state's size and content hash across an append, and refuses a read past its size", async () => {
    // The bytes below a state's size never change, so what a snapshot fixes is its size and content hash.
    const file = await AppendOnlyFile.open(temp.dir, "commitments");
    const first = bytes(72);
    await file.append(1, first);
    const snapshot = file.snapshot();
    const added = bytes(36);
    await file.append(2, added);
    expect([snapshot.height, snapshot.size, snapshot.contentHash]).toEqual([1, 72, sha256(first)]);
    expect(await snapshot.read(0, 72)).toEqual(first);
    await expect(snapshot.read(0, 108)).rejects.toThrow(RangeError);
    await expect(snapshot.read(72, 73)).rejects.toThrow(RangeError);
    expect([file.size, await file.read(0, 108)]).toEqual([108, Uint8Array.from([...first, ...added])]);
    await file.close();
  });

  it("rewritten tail: a read across the mark, held while the mark moves on and the tail is rewritten, gives the snapshot's bytes", async () => {
    const io = heldIo();
    const file = await RewrittenTailFile.open(temp.dir, "spends", { io });
    const first = bytes(50);
    await file.rewriteTail(1, first, 30);
    const snapshot = file.snapshot();
    io.hold();
    const across = snapshot.read(10, 50);
    const fromObject = file.read(0, 50);
    await held(io);
    await file.rewriteTail(2, bytes(40), 30 + 35);
    await file.rewriteTail(3, bytes(9));
    io.release();
    expect(await across).toEqual(first.subarray(10, 50));
    expect(await fromObject).toEqual(first);
    expect(sha256(await snapshot.read(0, 50))).toBe(snapshot.contentHash);
    await file.close();
  });

  it("rewritten tail: a snapshot's tail is its own after the tail is rewritten in place", async () => {
    const file = await RewrittenTailFile.open(temp.dir, "spends");
    const first = bytes(20);
    await file.rewriteTail(1, first, 8);
    const snapshot = file.snapshot();
    await file.rewriteTail(2, bytes(12));
    expect(await snapshot.read(8, 20)).toEqual(first.subarray(8));
    await file.close();
  });

  it("in place: a snapshot keeps its bytes after a block changes them", async () => {
    const file = await InPlaceFile.open(temp.dir, "generation-paths");
    const first = bytes(64);
    await file.write(1, [{ offset: 0, bytes: first }]);
    const snapshot = file.snapshot();
    await file.write(2, [{ offset: 0, bytes: bytes(64) }]);
    const read = await snapshot.read(0, 64);
    expect([read, sha256(read)]).toEqual([first, snapshot.contentHash]);
    read[0] = (read[0] as number) ^ 1;
    expect(await snapshot.read(0, 64)).toEqual(first);
    await file.close();
  });
});
