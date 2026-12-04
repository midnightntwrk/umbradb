import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppendOnlyFile,
  type FileIo,
  type FileState,
  InPlaceFile,
  nodeFileIo,
  type PublicFile,
  RewrittenTailFile,
} from "../../../../src/private-sync/tables/files/index.js";
import { seeded, sha256, tempDir } from "./helpers.js";

/**
 * A block that adds nothing to a file: its state joins the window in memory and nothing is written to disk, so the
 * record keeps the height of the last block that changed the file. A start reports that height; the blocks after it,
 * given again, add nothing again.
 */

let temp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  temp = await tempDir();
});
afterEach(async () => {
  await temp.remove();
});

/** Node.js's file operations, counting every change made on disk. */
function countingIo(): FileIo & { count: { open: number; write: number; sync: number; rename: number; directorySync: number } } {
  const count = { open: 0, write: 0, sync: 0, rename: 0, directorySync: 0 };
  return {
    count,
    mkdir: (dir) => nodeFileIo.mkdir(dir),
    size: (path) => nodeFileIo.size(path),
    async open(path, mode) {
      if (mode !== "read") count.open += 1;
      const file = await nodeFileIo.open(path, mode);
      return {
        read: (position, length) => file.read(position, length),
        async write(position, bytes) {
          count.write += 1;
          await file.write(position, bytes);
        },
        truncate: (length) => file.truncate(length),
        async sync() {
          count.sync += 1;
          await file.sync();
        },
        close: () => file.close(),
      };
    },
    async rename(from, to) {
      count.rename += 1;
      await nodeFileIo.rename(from, to);
    },
    async syncDirectory(dir) {
      count.directorySync += 1;
      await nodeFileIo.syncDirectory(dir);
    },
  };
}

const random = seeded(31);
const A = random.bytes(40);
const B = random.bytes(24);

/** Each class: open it, a block that changes it (`bytes` distinct per call), and a block that adds nothing. */
const CLASSES = [
  {
    title: "AppendOnlyFile",
    open: (dir: string, io?: FileIo): Promise<PublicFile> => AppendOnlyFile.open(dir, "commitments", io === undefined ? {} : { io }),
    change: (file: PublicFile, height: number, bytes: Uint8Array) => (file as AppendOnlyFile).append(height, bytes),
    nothing: (file: PublicFile, height: number) => (file as AppendOnlyFile).append(height, new Uint8Array(0)),
  },
  {
    title: "RewrittenTailFile, the same tail and mark",
    open: (dir: string, io?: FileIo): Promise<PublicFile> => RewrittenTailFile.open(dir, "spends", io === undefined ? {} : { io }),
    change: (file: PublicFile, height: number, bytes: Uint8Array) => (file as RewrittenTailFile).rewriteTail(height, bytes),
    nothing: async (file: PublicFile, height: number) => {
      const tail = file as RewrittenTailFile;
      return tail.rewriteTail(height, await tail.read(tail.mark, tail.size));
    },
  },
  {
    title: "InPlaceFile, no edit",
    open: (dir: string, io?: FileIo): Promise<PublicFile> => InPlaceFile.open(dir, "generation-paths", io === undefined ? {} : { io }),
    change: (file: PublicFile, height: number, bytes: Uint8Array) => (file as InPlaceFile).write(height, [{ offset: 0, bytes }]),
    nothing: (file: PublicFile, height: number) => (file as InPlaceFile).write(height, []),
  },
  {
    title: "InPlaceFile, edits that change no byte",
    open: (dir: string, io?: FileIo): Promise<PublicFile> => InPlaceFile.open(dir, "generation-paths", io === undefined ? {} : { io }),
    change: (file: PublicFile, height: number, bytes: Uint8Array) => (file as InPlaceFile).write(height, [{ offset: 0, bytes }]),
    nothing: async (file: PublicFile, height: number) => (file as InPlaceFile).write(height, [{ offset: 2, bytes: await file.read(2, 6) }]),
  },
] as const;

describe.each(CLASSES)("blocks that add nothing: $title", (kind) => {
  it("500 of them open, write, sync and rename nothing on disk", async () => {
    const io = countingIo();
    const file = await kind.open(temp.dir, io);
    await kind.change(file, 1, A);
    const before = { ...io.count };
    for (let height = 2; height <= 501; height += 1) await kind.nothing(file, height);
    expect(io.count).toEqual(before);
    expect([file.height, file.stateAt(501)?.contentHash, file.stateAt(482)?.contentHash]).toEqual([501, file.contentHash, file.contentHash]);
    await file.close();
  });

  it("each joins the window: a height that added nothing has the content hash of the block before it", async () => {
    const file = await kind.open(temp.dir);
    const states: FileState[] = [await kind.change(file, 1, A)];
    for (let height = 2; height <= 5; height += 1) states.push(await kind.nothing(file, height));
    states.push(await kind.change(file, 6, B));
    states.push(await kind.nothing(file, 7));
    expect(file.states).toEqual(states);
    expect(states.map((state) => state.height)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const contentHashes = states.map((state) => state.contentHash);
    expect(new Set(contentHashes.slice(0, 5)).size).toBe(1);
    expect(contentHashes[5]).not.toBe(contentHashes[0]);
    expect(contentHashes[6]).toBe(contentHashes[5]);
    for (let height = 1; height <= 7; height += 1) expect(file.stateAt(height)).toEqual(states[height - 1]);
    expect(sha256(await file.read(0, file.size))).toBe(contentHashes[6]);
    await file.close();
  });

  it("a start reports the last block that changed the file; the blocks after it, given again, add nothing and end in the same state", async () => {
    const file = await kind.open(temp.dir);
    await kind.change(file, 1, A);
    await kind.change(file, 2, B);
    for (let height = 3; height <= 6; height += 1) await kind.nothing(file, height);
    const ended = { height: file.height, size: file.size, contentHash: file.contentHash, bytes: await file.read(0, file.size) };
    await file.close();

    const again = await kind.open(temp.dir);
    expect([again.height, again.size, again.contentHash]).toEqual([2, ended.size, ended.contentHash]);
    expect(again.states).toEqual([{ height: 2, size: ended.size, contentHash: ended.contentHash }]);
    for (let height = 3; height <= 6; height += 1) await kind.nothing(again, height);
    expect([again.height, again.size, again.contentHash]).toEqual([ended.height, ended.size, ended.contentHash]);
    expect(await again.read(0, again.size)).toEqual(ended.bytes);
    expect(again.states.map((state) => state.height)).toEqual([2, 3, 4, 5, 6]);
    await again.close();
  });
});

describe("a file no block has changed yet", () => {
  it("keeps no height at a start: the blocks that added nothing are given again from the module's first", async () => {
    const file = await AppendOnlyFile.open(temp.dir, "first-coins-changes");
    for (let height = 10; height <= 12; height += 1) await file.append(height, new Uint8Array(0));
    expect(file.height).toBe(12);
    await file.close();
    const again = await AppendOnlyFile.open(temp.dir, "first-coins-changes");
    expect([again.height, again.size, again.states]).toEqual([undefined, 0, []]);
    await again.close();
  });
});
