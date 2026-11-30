import { pbkdf2 } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { responseBytes } from "../../../src/private-sync/ipir-sp/client/index.js";
import {
  DEFAULT_ANSWERS_IN_FLIGHT,
  type IpirSpAddon,
  IpirSpError,
  load,
} from "../../../src/private-sync/ipir-sp/index.js";
import { ADDON_FILE, addonOrSkip, rowOf, rowsRead, tableCells, wallet } from "./helpers.js";

/**
 * Answers in flight, through the add-on's TypeScript layer: an answer runs on the add-on's pool and holds no thread of
 * Node's own, so the process's file, DNS and crypto work goes on beside any number of answers; answers in flight are
 * bounded per process, and a call above the bound is refused at once with kind `busy`; a call that is not whole
 * requests, or holds more than 32, is refused before anything is copied or queued. The add-on's test-only hold keeps
 * answers in flight while the test acts. Skipped, with the reason, when the add-on is not built.
 */

const { addon, skip } = addonOrSkip();
const RING = 2048;
const ROWS = 2048;

interface Hooks {
  testHold(options: { answers?: string; blockJobs?: string }): void;
  testHolds(): { answersInFlight: number; answersWaiting: number; blockJobsWaiting: number; blockJobsDone: number };
}

const hooks = (): Hooks => createRequire(import.meta.url)(ADDON_FILE) as Hooks;

async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`waited a minute for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

async function rejection(promise: Promise<unknown>): Promise<IpirSpError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(IpirSpError);
  return error as IpirSpError;
}

describe.skipIf(addon === undefined)(`answers in flight${skip}`, () => {
  const ipir = addon as IpirSpAddon;
  afterEach(() => {
    hooks().testHold({ answers: "run", blockJobs: "run" });
    load({ path: ADDON_FILE, maxAnswersInFlight: DEFAULT_ANSWERS_IN_FLIGHT });
  });

  it("an answer holds no thread of Node's: file and crypto work go on beside answers in flight", async () => {
    const cells = tableCells(ROWS, RING, 401);
    const { table } = await ipir.build({ rows: ROWS, capacity: 1, cells });
    const w = await wallet({ rows: ROWS, cols: RING, masks: table.publishedMasks().bytes });
    const call = w.call(rowsRead(ROWS));
    hooks().testHold({ answers: "hold" });
    // More answers than libuv has threads (4 unless UV_THREADPOOL_SIZE says otherwise).
    const answering = Array.from({ length: 6 }, () => table.respond(call.bytes));
    expect(hooks().testHolds().answersInFlight).toBe(6);
    await until(() => hooks().testHolds().answersWaiting > 0, "an answer to reach the hold");
    // Work of libuv's thread pool, issued while every answer is in flight and some are held on the add-on's pool.
    const file = await readFile(new URL(import.meta.url));
    expect(file.length).toBeGreaterThan(0);
    const key = await new Promise<Buffer>((resolve, reject) =>
      pbkdf2("password", "salt", 1000, 32, "sha256", (error, derived) => (error ? reject(error) : resolve(derived))),
    );
    expect(key.length).toBe(32);
    expect(hooks().testHolds().answersInFlight).toBe(6);
    hooks().testHold({ answers: "run" });
    const answers = await Promise.all(answering);
    // One call to one table gets one sequence of bytes; a request's state decodes once.
    for (const bytes of answers) expect(bytes).toEqual(answers[0]);
    call.decode(answers[0]!).forEach((row, i) => expect(row).toEqual(rowOf(cells, ROWS, rowsRead(ROWS)[i]!)));
    expect(hooks().testHolds().answersInFlight).toBe(0);
    w.free();
    table.release();
  });

  it("above the bound of answers in flight a call is refused at once with kind busy; below it, answered", async () => {
    const cells = tableCells(ROWS, RING, 402);
    const bounded = load({ path: ADDON_FILE, maxAnswersInFlight: 2 });
    const { table } = await bounded.build({ rows: ROWS, capacity: 1, cells });
    const w = await wallet({ rows: ROWS, cols: RING, masks: table.publishedMasks().bytes });
    const call = w.call([3]);
    hooks().testHold({ answers: "hold" });
    const held = [table.respond(call.bytes), table.respond(call.bytes)];
    expect(hooks().testHolds().answersInFlight).toBe(2);
    const busy = await rejection(table.respond(call.bytes));
    expect(busy.kind).toBe("busy");
    expect(busy.message).toContain("2 answers are in flight");
    // A malformed call is refused for what it is, before the bound is looked at.
    const short = await rejection(table.respond(call.bytes.subarray(1)));
    expect([short.kind, short.message]).toEqual(["refused", expect.stringContaining("whole requests")]);
    const each = call.bytes.length;
    const tooMany = await rejection(table.respond(new Uint8Array(33 * each)));
    expect([tooMany.kind, tooMany.message]).toEqual(["refused", expect.stringContaining("at most 32 requests, got 33")]);
    expect(hooks().testHolds().answersInFlight).toBe(2);
    hooks().testHold({ answers: "run" });
    for (const answer of await Promise.all(held)) expect(answer.length).toBe(responseBytes(RING));
    // The room is back once they are answered.
    expect(call.decode(await table.respond(call.bytes))[0]).toEqual(rowOf(cells, ROWS, 3));
    expect(() => load({ path: ADDON_FILE, maxAnswersInFlight: 0 })).toThrow(
      expect.objectContaining({ kind: "invalid", message: expect.stringContaining("maxAnswersInFlight") }),
    );
    w.free();
    table.release();
  });

  it("a call of 32 requests is answered, one of 33 is refused before it is copied", async () => {
    const cells = tableCells(ROWS, RING, 403);
    const { table } = await ipir.build({ rows: ROWS, capacity: 1, cells });
    const w = await wallet({ rows: ROWS, cols: RING, masks: table.publishedMasks().bytes });
    const rows = Array.from({ length: 33 }, (_, i) => (i * 61 + 7) % ROWS);
    const call = w.call(rows);
    const each = call.bytes.length / 33;
    const refused = await rejection(table.respond(call.bytes));
    expect([refused.kind, refused.message]).toEqual(["refused", "a call holds at most 32 requests, got 33"]);
    const answers = await table.respond(call.bytes.subarray(0, 32 * each));
    expect(answers.length).toBe(32 * responseBytes(RING));
    w.free();
    table.release();
  });
});
