import { describe, expect, it } from "vitest";

import type { EngineBuildInput, EngineBuilt, EngineTable, ModuleFollower, NameView, TableEngine } from "../../../../src/private-sync/tables/follow/index.js";
import { HeightLeft } from "../../../../src/private-sync/tables/index.js";
import { seeded } from "../random.js";
import { SMALL, TestChain } from "./chain.js";
import { deferred, follow, requestsFor, SHIELDED_NAMES, startFollower, wholeTables } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * One publication for a module, and the calls beside it: a call enters when it is made, with nothing holding,
 * ordering or limiting it, and is answered with the tables of the height it read, never a mix of two heights; a call
 * processed when its height is no longer served is refused as gone (`HeightLeft`), the outcome of a height that left.
 */

const p = SMALL;
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The reference answers of `call` at `height`: each name's tables built whole at the followed shape of that height. */
async function referenceAnswers(chain: TestChain, views: ReadonlyMap<string, NameView>, height: number, call: Uint8Array): Promise<Map<string, string>> {
  const engine = new StandInEngine({ profile: p });
  const out = new Map<string, string>();
  for (const [name, view] of views) {
    const tables = await wholeTables(engine, p, chain, name, view, height);
    for (let k = 0; k < tables.length; k++) out.set(`${name}/${k}`, Buffer.from((await tables[k]!.answer(call)).answers).toString("hex"));
    for (const t of tables) t.release();
  }
  return out;
}

const viewsOf = (follower: ModuleFollower): Map<string, NameView> => new Map(follower.names.map((n) => [n, follower.view(n)]));

/**
 * An engine whose tables process a call only when the test lets it (`next()`), as an engine that queues its calls: the
 * call takes the table's served blocks when it is processed, not when it is made.
 */
class QueuedEngine implements TableEngine {
  readonly queue: (() => void)[] = [];
  constructor(readonly inner: StandInEngine) {}

  async build(input: EngineBuildInput): Promise<EngineBuilt> {
    const built = await this.inner.build(input);
    const table = built.table;
    const queue = this.queue;
    const queued: EngineTable = {
      rows: table.rows,
      capacity: table.capacity,
      prepareBlock: (block, edits) => table.prepareBlock(block, edits),
      serve: (prepared) => table.serve(prepared),
      discard: (prepared) => table.discard(prepared),
      answer: async (call) => {
        await new Promise<void>((resolve) => queue.push(resolve));
        return table.answer(call);
      },
      answerPast: (call, past) => table.answerPast(call, past),
      masks: (block) => table.masks(block),
      info: () => table.info(),
      release: () => table.release(),
    };
    return { ...built, table: queued };
  }

  /** Processes the oldest call waiting. */
  next(): void {
    this.queue.shift()!();
  }
}

describe("one publication for a module", () => {
  it("answers every call made during 30 heights with the tables of the height it read, and refuses as gone exactly those processed after it left", async () => {
    const chain = new TestChain("publication", SHIELDED_NAMES, 40).grow(30);
    // Every interleaving is forced: calls before a height's preparation, while its blocks compile (held), and after its
    // publication; some answers held inside the engine across the publication; some calls made only after the next
    // publication, for the height read before it, as a route whose handler reads the module's state in one turn and
    // calls in a later one. The choices come from a seeded stream.
    const draw = seeded(0x18f0110);
    let compiles = deferred();
    let compiling = deferred();
    const heldAnswers: (() => void)[] = [];
    const engine = new StandInEngine({
      profile: p,
      compileHook: () => {
        compiling.resolve();
        return compiles.promise;
      },
      answerHook: () => (draw.next() < 0.5 ? undefined : new Promise<void>((resolve) => heldAnswers.push(resolve))),
    });
    compiles.resolve();
    const follower = await startFollower(chain, engine, p);
    const call = requestsFor(p, 256);
    const views = new Map<number, Map<string, NameView>>([[40, viewsOf(follower)]]);
    type Result = { height: number; key: string; answer?: string; gone?: boolean; left: boolean };
    const results: Promise<Result>[] = [];
    const afterPublication: (() => void)[] = [];
    /** A call to table 0 of `name` for `height`; `left` says whether that height was no longer served when it was made. */
    const answer = (name: string, height: number): Promise<Result> => {
      const left = follower.height !== height;
      return follower.answer({ name, table: 0, height }, call).then(
        (bytes) => ({ height, key: `${name}/0`, answer: Buffer.from(bytes).toString("hex"), left }),
        (error: unknown) => {
          if (!(error instanceof HeightLeft)) throw error;
          return { height, key: `${name}/0`, gone: true, left };
        },
      );
    };
    const ask = (): void => {
      for (const name of follower.names) {
        for (let n = draw.int(0, 2); n > 0; n--) {
          const height = follower.height;
          if (draw.next() < 0.3) results.push(new Promise<Result>((resolve, reject) => afterPublication.push(() => void answer(name, height).then(resolve, reject))));
          else results.push(answer(name, height));
        }
      }
    };
    for (let h = 41; h <= chain.height; h++) {
      ask();
      await tick();
      compiles = deferred();
      compiling = deferred();
      const preparing = follower.prepare(h, chain.changesAt(h));
      await compiling.promise;
      ask();
      compiles.resolve();
      follower.publish(await preparing);
      views.set(h, viewsOf(follower));
      for (const made of afterPublication.splice(0)) made();
      for (const release of heldAnswers.splice(0)) release();
      ask();
      await tick();
    }
    for (const made of afterPublication.splice(0)) made();
    for (let i = 0; i < 10 && heldAnswers.length > 0; i++) {
      for (const release of heldAnswers.splice(0)) release();
      await tick();
    }
    const settled = await Promise.all(results);
    const answered = settled.filter((r) => r.answer !== undefined);
    expect(answered.length).toBeGreaterThan(100);
    // A call is gone exactly when its height had left as it was processed; every other one is answered.
    expect(settled.filter((r) => r.gone === true).length).toBeGreaterThan(10);
    for (const r of settled) expect(r.gone === true, `${r.key} read at ${r.height}`).toBe(r.left);
    const heights = new Set(answered.map((r) => r.height));
    expect(heights.size).toBe(31);
    for (const height of heights) {
      const reference = await referenceAnswers(chain, views.get(height)!, height, call);
      for (const r of answered.filter((a) => a.height === height)) expect(r.answer, `${r.key} read at ${r.height}`).toBe(reference.get(r.key));
    }
    follower.close();
  });

  it("answers a call made while a height's blocks compile at once, with the tables of the height before", async () => {
    const chain = new TestChain("before", SHIELDED_NAMES, 40).grow(1);
    const hold = deferred();
    const compiling = deferred();
    let holding = false;
    const engine = new StandInEngine({
      profile: p,
      compileHook: () => {
        if (!holding) return undefined;
        compiling.resolve();
        return hold.promise;
      },
    });
    const follower = await startFollower(chain, engine, p);
    const call = requestsFor(p, 256);
    const before = await referenceAnswers(chain, viewsOf(follower), 40, call);
    holding = true;
    const preparing = follower.prepare(41, chain.changesAt(41));
    await compiling.promise;
    // The compiles are held: the call is answered all the same.
    const answer = await follower.answer({ name: "commitments", table: 0, height: 40 }, call);
    expect(Buffer.from(answer).toString("hex")).toBe(before.get("commitments/0"));
    hold.resolve();
    follower.publish(await preparing);
    await expect(follower.answer({ name: "commitments", table: 0, height: 40 }, call)).rejects.toBeInstanceOf(HeightLeft);
    follower.close();
  });

  it("refuses as gone a call for a height served when it was made and no longer served when it is processed", async () => {
    const chain = new TestChain("gone-when-processed", SHIELDED_NAMES, 40);
    chain.push({ commitments: { appended: [new Uint8Array(98).fill(1)] } });
    chain.push({ commitments: { appended: [new Uint8Array(98).fill(2)] } });
    const engine = new QueuedEngine(new StandInEngine({ profile: p }));
    const follower = await startFollower(chain, engine, p);
    // Row 240 holds records 1,200 and 1,201 of `commitments` (5 a row), appended at 41 and 42.
    const call = requestsFor(p, 256, [240]);
    const before = await referenceAnswers(chain, viewsOf(follower), 40, call);
    const outcome = (answer: Promise<Uint8Array>): Promise<string> =>
      answer.then(
        (bytes) => Buffer.from(bytes).toString("hex"),
        (error: unknown) => (error instanceof HeightLeft ? "gone" : `failed: ${String(error)}`),
      );
    // A route read height 40 and calls only after 41 was published: the follower refuses it, the engine never sees it.
    const read = follower.height;
    await follow(follower, chain, 41);
    expect(await outcome(follower.answer({ name: "commitments", table: 0, height: read }, call))).toBe("gone");
    expect(engine.queue).toHaveLength(0);
    // Calls for 41 enter at once; the engine processes the first before 42 is published and the other two after.
    const first = outcome(follower.answer({ name: "commitments", table: 0, height: 41 }, call));
    const others = [0, 1].map(() => outcome(follower.answer({ name: "commitments", table: 0, height: 41 }, call)));
    expect(engine.queue).toHaveLength(3);
    const at41 = await referenceAnswers(chain, viewsOf(follower), 41, call);
    engine.next();
    expect(await first).toBe(at41.get("commitments/0"));
    await follow(follower, chain, 42);
    engine.next();
    engine.next();
    expect(await Promise.all(others)).toEqual(["gone", "gone"]);
    expect(at41.get("commitments/0")).not.toBe(before.get("commitments/0"));
    follower.close();
  });
});
