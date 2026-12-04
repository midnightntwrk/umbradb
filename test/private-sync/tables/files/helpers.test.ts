import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  checkName,
  checkRange,
  checkWhole,
  DEFAULT_CONTENT_TYPE,
  EMPTY_CONTENT_HASH,
  equalBytes,
  FileWindow,
  type FileRecord,
  hashFileRange,
  nodeFileIo,
  openRecord,
  ownBytes,
  PublicFileError,
  readRecord,
  readWhole,
  recordPath,
  resolveOptions,
  Sha256,
  sha256Hex,
  WINDOW_HEIGHTS,
  WriteGuard,
  writeRecord,
  writeWhole,
} from "../../../../src/private-sync/tables/files/index.js";
import { countingMeter, seeded, sha256, tempDir } from "./helpers.js";

/** The helpers every public file shares: names, ranges, the window, the write rules, the hash, the I/O, the record. */

let temp: Awaited<ReturnType<typeof tempDir>>;
beforeEach(async () => {
  temp = await tempDir();
});
afterEach(async () => {
  await temp.remove();
});

const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error instanceof PublicFileError ? error.code : `not a PublicFileError: ${String(error)}`;
  }
};

describe("names, whole numbers and ranges", () => {
  it("takes the routes' file names and refuses anything that could leave the directory", () => {
    for (const name of ["commitments", "spends-chunks", "date-map", "first-coins-changes", "a", "0"]) expect(checkName(name)).toBe(name);
    for (const name of ["", "../x", "a/b", "A", "a.b", "-a", "a".repeat(65), 7 as unknown as string]) expect(() => checkName(name)).toThrow(TypeError);
  });

  it("checks whole numbers and a read's range against a size", () => {
    expect(checkWhole(0, "x")).toBe(0);
    expect(checkWhole(2 ** 53 - 1, "x")).toBe(2 ** 53 - 1);
    for (const value of [-1, 1.5, Number.NaN, 2 ** 53, "1" as unknown as number]) expect(() => checkWhole(value, "x")).toThrow(RangeError);
    expect(() => checkWhole(0, "x", 1)).toThrow(/from 1/);
    expect(() => checkRange(0, 10, 10)).not.toThrow();
    expect(() => checkRange(5, 5, 10)).not.toThrow();
    expect(() => checkRange(6, 5, 10)).toThrow(/outside a file of 10 bytes/);
    expect(() => checkRange(0, 11, 10)).toThrow(RangeError);
    expect(() => checkRange(-1, 1, 10)).toThrow(RangeError);
  });

  it("copies bytes it keeps, compares bytes, and gives the options' defaults", () => {
    const bytes = Uint8Array.of(1, 2, 3);
    const own = ownBytes(bytes, "x");
    bytes[0] = 9;
    expect([...own]).toEqual([1, 2, 3]);
    expect(() => ownBytes([1] as unknown as Uint8Array, "x")).toThrow(TypeError);
    expect(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 2))).toBe(true);
    expect(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 3))).toBe(false);
    expect(equalBytes(new Uint8Array(4).subarray(1, 3), new Uint8Array(2))).toBe(true);
    expect(resolveOptions({})).toEqual({ io: nodeFileIo, contentType: DEFAULT_CONTENT_TYPE, meter: undefined, windowHeights: WINDOW_HEIGHTS });
    expect(() => resolveOptions({ contentType: "" })).toThrow(TypeError);
    expect(() => resolveOptions({ windowHeights: 0 })).toThrow(RangeError);
  });

  it("names its refusals with a code and keeps their cause", () => {
    const cause = new Error("disk");
    const error = new PublicFileError("broken", "m", { cause });
    expect([error.name, error.code, error.message, error.cause]).toEqual(["PublicFileError", "broken", "m", cause]);
  });
});

describe("the window: the states of the last heights", () => {
  it("keeps the last WINDOW_HEIGHTS states, oldest first, and finds a height in it", () => {
    const window = new FileWindow(WINDOW_HEIGHTS);
    expect(window.current).toBeUndefined();
    for (let height = 1; height <= 25; height += 1) window.push({ height, size: height * 10, contentHash: `e${height}` });
    expect(window.states.map((state) => state.height)).toEqual(Array.from({ length: 20 }, (_, index) => index + 6));
    expect(window.current).toEqual({ height: 25, size: 250, contentHash: "e25" });
    expect(window.at(6)).toEqual({ height: 6, size: 60, contentHash: "e6" });
    expect(window.at(5)).toBeUndefined();
    expect(Object.isFrozen(window.at(6))).toBe(true);
    expect(() => new FileWindow(0)).toThrow(RangeError);
  });
});

describe("the write rules", () => {
  it("refuses a height not above the current one, a write while one runs, and any write after a failed one", async () => {
    const guard = new WriteGuard("f");
    expect(() => guard.check(5, 5)).toThrow(expect.objectContaining({ code: "height-order" }));
    expect(() => guard.check(4, 5)).toThrow(expect.objectContaining({ code: "height-order" }));
    expect(() => guard.check(-1, undefined)).toThrow(RangeError);
    guard.check(0, undefined);
    let release: () => void = () => {};
    const running = guard.run(() => new Promise<void>((done) => (release = done)));
    expect(() => guard.check(6, 5)).toThrow(expect.objectContaining({ code: "busy" }));
    release();
    await running;
    const cause = new Error("disk full");
    await expect(guard.run(() => Promise.reject(cause))).rejects.toBe(cause);
    let thrown: unknown;
    try {
      guard.check(7, 5);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "broken", cause });
    expect(await guard.close()).toBe(true);
    expect(await guard.close()).toBe(false);
    expect(() => guard.check(8, 5)).toThrow(expect.objectContaining({ code: "closed" }));
    expect(() => guard.checkOpen()).toThrow(expect.objectContaining({ code: "closed" }));
  });

  it("a close waits for the write in progress, refuses writes asked meanwhile, and ends whether the write succeeds or fails", async () => {
    const guard = new WriteGuard("f");
    let release: () => void = () => {};
    const running = guard.run(() => new Promise<string>((done) => (release = () => done("written"))));
    let closed: boolean | undefined;
    const closing = guard.close().then((value) => (closed = value));
    const second = guard.close();
    expect(() => guard.check(6, 5)).toThrow(expect.objectContaining({ code: "closed" }));
    // Reads go on until the write ends.
    guard.checkOpen();
    await new Promise((done) => setImmediate(done));
    expect(closed).toBeUndefined();
    release();
    expect(await running).toBe("written");
    await closing;
    expect([closed, await second]).toEqual([true, false]);
    expect(() => guard.checkOpen()).toThrow(expect.objectContaining({ code: "closed" }));

    const failing = new WriteGuard("g");
    let fail: () => void = () => {};
    const failed = failing.run(() => new Promise<void>((_, reject) => (fail = () => reject(new Error("disk")))));
    const closingFailed = failing.close();
    fail();
    await expect(failed).rejects.toThrow("disk");
    expect(await closingFailed).toBe(true);
  });
});

describe("the hash", () => {
  it("is SHA-256 in lower-case hex, continued after a digest, copied independently, metered", () => {
    const meter = countingMeter();
    const state = Sha256.empty(meter);
    expect(state.hex()).toBe(EMPTY_CONTENT_HASH);
    expect(EMPTY_CONTENT_HASH).toBe(sha256(new Uint8Array(0)));
    state.update(Uint8Array.of(1, 2, 3));
    const copy = state.copy();
    copy.update(Uint8Array.of(4));
    expect(state.hex()).toBe(sha256(Uint8Array.of(1, 2, 3)));
    expect(state.update(Uint8Array.of(4)).hex()).toBe(sha256(Uint8Array.of(1, 2, 3, 4)));
    expect(copy.hex()).toBe(sha256(Uint8Array.of(1, 2, 3, 4)));
    expect(meter.bytes).toBe(5);
    expect(sha256Hex(Uint8Array.of(7), meter)).toBe(sha256(Uint8Array.of(7)));
    expect(meter.bytes).toBe(6);
    expect(sha256Hex(Uint8Array.of(7))).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hashes a range of a file read from disk in parts, across the 4 MiB part", async () => {
    const bytes = seeded(1).bytes(4 * 1024 * 1024 + 3);
    const path = join(temp.dir, "big");
    await writeFile(path, bytes);
    const file = await nodeFileIo.open(path, "read");
    try {
      expect((await hashFileRange(Sha256.empty(), file, 1, bytes.byteLength)).hex()).toBe(sha256(bytes.subarray(1)));
      expect((await hashFileRange(Sha256.empty(), file, 5, 5)).hex()).toBe(EMPTY_CONTENT_HASH);
    } finally {
      await file.close();
    }
  });
});

describe("Node.js's file operations", () => {
  it("makes directories, tells sizes, opens in three modes, writes and reads by position", async () => {
    const dir = join(temp.dir, "a", "b");
    await nodeFileIo.mkdir(dir);
    await nodeFileIo.mkdir(dir);
    const path = join(dir, "f");
    expect(await nodeFileIo.size(path)).toBeUndefined();
    await expect(nodeFileIo.open(path, "read")).rejects.toMatchObject({ code: "ENOENT" });
    const file = await nodeFileIo.open(path, "update");
    await file.write(0, Uint8Array.of(1, 2, 3, 4));
    await file.write(2, Uint8Array.of(9));
    await file.sync();
    expect([...(await file.read(1, 3))]).toEqual([2, 9, 4]);
    await expect(file.read(2, 3)).rejects.toThrow(/ends at byte 4, before byte 5/);
    await file.truncate(2);
    await file.close();
    expect(await nodeFileIo.size(path)).toBe(2);
    const again = await nodeFileIo.open(path, "update");
    expect([...(await again.read(0, 2))]).toEqual([1, 2]);
    await again.close();
    await writeWhole(nodeFileIo, path, Uint8Array.of(7));
    expect([...(await readWhole(nodeFileIo, path, 1))]).toEqual([7]);
    await writeWhole(nodeFileIo, path, new Uint8Array(0));
    expect([...(await readWhole(nodeFileIo, path, 0))]).toEqual([]);
    await nodeFileIo.rename(path, join(dir, "g"));
    await nodeFileIo.syncDirectory(dir);
    expect(await nodeFileIo.size(path)).toBeUndefined();
    expect(await nodeFileIo.size(join(dir, "g"))).toBe(0);
  });

  it("gives an error that is not a missing file as it is", async () => {
    const path = join(temp.dir, "plain");
    await writeFile(path, "x");
    await expect(nodeFileIo.size(join(path, "under"))).rejects.toMatchObject({ code: "ENOTDIR" });
  });
});

describe("the record", () => {
  const records: FileRecord[] = [
    { format: 2, kind: "append-only", height: 7, size: 36, contentHash: EMPTY_CONTENT_HASH },
    { format: 2, kind: "rewritten-tail", height: null, size: 10, contentHash: EMPTY_CONTENT_HASH, mark: 4, slot: 1 },
    { format: 2, kind: "in-place", height: 0, size: 0, contentHash: EMPTY_CONTENT_HASH, slot: 0 },
  ];

  it("is written by rename, its keys in order, and read back as written", async () => {
    for (const record of records) {
      await writeRecord(nodeFileIo, temp.dir, "f", record);
      expect(await readRecord(nodeFileIo, temp.dir, "f", record.kind)).toEqual(record);
      expect(await nodeFileIo.size(`${recordPath(temp.dir, "f")}.tmp`)).toBeUndefined();
    }
    await writeRecord(nodeFileIo, temp.dir, "g", { slot: 1, mark: 2, contentHash: EMPTY_CONTENT_HASH, size: 3, height: 4, kind: "rewritten-tail", format: 2 });
    const recordSize = (await nodeFileIo.size(recordPath(temp.dir, "g"))) as number;
    expect(new TextDecoder().decode(await readWhole(nodeFileIo, recordPath(temp.dir, "g"), recordSize))).toBe(
      `{"format":2,"kind":"rewritten-tail","height":4,"size":3,"contentHash":"${EMPTY_CONTENT_HASH}","mark":2,"slot":1}\n`,
    );
    expect(await readRecord(nodeFileIo, temp.dir, "none", "append-only")).toBeUndefined();
  });

  it("refuses a record that is not JSON, of another format or kind, or with a field missing, extra or out of range", async () => {
    const good = { format: 2, kind: "rewritten-tail", height: 1, size: 10, contentHash: EMPTY_CONTENT_HASH, mark: 4, slot: 0 };
    const bad: [string, string][] = [
      ["{", "it is not JSON"],
      ["[]", "it is not a JSON object"],
      [JSON.stringify({ ...good, kind: "in-place" }), "not a rewritten-tail file's record"],
      [JSON.stringify({ ...good, extra: 1 }), "its keys are not"],
      [JSON.stringify({ ...good, slot: undefined }), "its keys are not"],
      [JSON.stringify({ ...good, format: 1 }), "its format is 1, not 2"],
      // The record of the build before the content hash was named so: refused for its format, before its keys.
      [JSON.stringify({ format: 1, kind: "rewritten-tail", height: 1, size: 10, etag: EMPTY_CONTENT_HASH, mark: 4, slot: 0 }), "its format is 1, not 2"],
      [JSON.stringify({ ...good, height: -1 }), "its height"],
      [JSON.stringify({ ...good, size: 1.5 }), "its size"],
      [JSON.stringify({ ...good, contentHash: EMPTY_CONTENT_HASH.toUpperCase() }), "its contentHash"],
      [JSON.stringify({ ...good, mark: 11 }), "its mark"],
      [JSON.stringify({ ...good, slot: 2 }), "its slot"],
    ];
    for (const [text, why] of bad) {
      await writeFile(recordPath(temp.dir, "f"), text);
      await expect(readRecord(nodeFileIo, temp.dir, "f", "rewritten-tail")).rejects.toMatchObject({ code: "bad-record", message: expect.stringContaining(why) });
    }
    await writeFile(recordPath(temp.dir, "f"), JSON.stringify({ format: 2, kind: "in-place", height: 1, size: 1, contentHash: EMPTY_CONTENT_HASH, slot: 3 }));
    await expect(readRecord(nodeFileIo, temp.dir, "f", "in-place")).rejects.toMatchObject({ code: "bad-record" });
  });

  it("is created when there is no record and no data, and refused when data is there without one", async () => {
    const initial: FileRecord = { format: 2, kind: "append-only", height: null, size: 0, contentHash: EMPTY_CONTENT_HASH };
    expect(await openRecord(nodeFileIo, temp.dir, "f", initial, [join(temp.dir, "f")])).toEqual(initial);
    expect(await readRecord(nodeFileIo, temp.dir, "f", "append-only")).toEqual(initial);
    await writeFile(join(temp.dir, "g"), "");
    expect(await codeOf(openRecord(nodeFileIo, temp.dir, "g", initial, [join(temp.dir, "g")]))).toBe("unknown-file");
  });
});
