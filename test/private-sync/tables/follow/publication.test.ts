import { describe, expect, it } from "vitest";

import { AnswerGate, type ModuleFollower, type NameView } from "../../../../src/private-sync/tables/follow/index.js";
import { HeightLeft } from "../../../../src/private-sync/tables/index.js";
import { seeded } from "../random.js";
import { SMALL, TestChain } from "./chain.js";
import { deferred, follow, requestsFor, SHIELDED_NAMES, startFollower, wholeTables } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * One publication for a module, and the gate in front of the CPU's answers: every call is answered with the tables of
 * the height it read, never a mix of two heights; a call made while a height is prepared waits and is answered as the
 * height before; the gate keeps the calls inside the engine to its limit and holds new ones while a block is
 * prepared, except for a table a device answers.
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

describe("one publication for a module", () => {
  it("answers every call made during 30 heights with the tables of the height it read, or refuses it as gone", async () => {
    const chain = new TestChain("publication", SHIELDED_NAMES, 40).grow(30);
    // Every interleaving is forced: calls before a height's preparation, while its blocks compile (held), and after its
    // publication; some answers held inside the engine across the publication. The choices come from a seeded stream.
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
    const follower = await startFollower(chain, engine, p, { gate: new AnswerGate({ limit: 3 }) });
    const call = requestsFor(p, 256);
    const views = new Map<number, Map<string, NameView>>([[40, viewsOf(follower)]]);
    const results: Promise<{ height: number; key: string; answer?: string; gone?: boolean }>[] = [];
    const ask = (): void => {
      for (const name of follower.names) {
        for (let n = draw.int(0, 2); n > 0; n--) {
          // The module's state read and the call made in one turn, as the query route's handler does.
          const height = follower.height;
          results.push(
            follower.answer({ name, table: 0, height }, call).then(
              (answer) => ({ height, key: `${name}/0`, answer: Buffer.from(answer).toString("hex") }),
              (error: unknown) => {
                if (!(error instanceof HeightLeft)) throw error;
                return { height, key: `${name}/0`, gone: true };
              },
            ),
          );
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
      for (const release of heldAnswers.splice(0)) release();
      ask();
      await tick();
    }
    for (const release of heldAnswers.splice(0)) release();
    const settled = await Promise.all(results);
    const answered = settled.filter((r) => r.answer !== undefined);
    expect(answered.length).toBeGreaterThan(100);
    expect(settled.some((r) => r.gone === true)).toBe(true);
    const heights = new Set(answered.map((r) => r.height));
    expect(heights.size).toBe(31);
    for (const height of heights) {
      const reference = await referenceAnswers(chain, views.get(height)!, height, call);
      for (const r of answered.filter((a) => a.height === height)) expect(r.answer, `${r.key} read at ${height}`).toBe(reference.get(r.key));
    }
    follower.close();
  });

  it("answers a call made while a height is prepared as the height before", async () => {
    const chain = new TestChain("before", SHIELDED_NAMES, 40).grow(1);
    const hold = deferred();
    let holding = false;
    const engine = new StandInEngine({ profile: p, compileHook: () => (holding ? hold.promise : undefined) });
    const follower = await startFollower(chain, engine, p);
    const call = requestsFor(p, 256);
    const before = await referenceAnswers(chain, viewsOf(follower), 40, call);
    holding = true;
    const preparing = follower.prepare(41, chain.changesAt(41));
    await tick();
    const answer = follower.answer({ name: "commitments", table: 0, height: 40 }, call);
    let settled = false;
    void answer.finally(() => {
      settled = true;
    });
    await tick();
    // The compiles are held: the call waits at the gate.
    expect(settled).toBe(false);
    expect(follower.gate.state()).toMatchObject({ waiting: 1, blocks: 1 });
    hold.resolve();
    follower.publish(await preparing);
    expect(Buffer.from(await answer).toString("hex")).toBe(before.get("commitments/0"));
    await expect(follower.answer({ name: "commitments", table: 0, height: 40 }, call)).rejects.toBeInstanceOf(HeightLeft);
    follower.close();
  });
});

describe("the gate in front of the CPU's answers", () => {
  it("keeps no more calls inside the engine than its limit", async () => {
    const chain = new TestChain("limit", SHIELDED_NAMES, 1);
    let inside = 0;
    let most = 0;
    const held: (() => void)[] = [];
    const engine = new StandInEngine({
      profile: p,
      answerHook: async () => {
        most = Math.max(most, ++inside);
        await new Promise<void>((resolve) => held.push(resolve));
        inside--;
      },
    });
    const follower = await startFollower(chain, engine, p, { gate: new AnswerGate({ limit: 2 }) });
    const call = requestsFor(p, 256);
    const calls = Promise.all(Array.from({ length: 12 }, () => follower.answer({ name: "commitments", table: 0, height: 1 }, call)));
    // Let the calls go one hold at a time: two are inside at every step.
    for (let answered = 0; answered < 12; answered++) {
      await tick();
      expect(inside).toBe(Math.min(2, 12 - answered));
      held.shift()!();
    }
    await calls;
    expect(most).toBe(2);
    expect(follower.gate.state()).toEqual({ limit: 2, inside: 0, waiting: 0, blocks: 0 });
    follower.close();
  });

  it("holds new calls while a block is prepared and lets them in, in order, when its compiles end", async () => {
    const chain = new TestChain("hold", SHIELDED_NAMES, 1).grow(1);
    const hold = deferred();
    let holding = false;
    const entered: number[] = [];
    let entering = 0;
    const engine = new StandInEngine({
      profile: p,
      compileHook: () => (holding ? hold.promise : undefined),
      answerHook: () => void entered.push(entering++),
    });
    const follower = await startFollower(chain, engine, p, { gate: new AnswerGate({ limit: 1 }) });
    const call = requestsFor(p, 256);
    holding = true;
    const preparing = follower.prepare(2, chain.changesAt(2));
    await tick();
    const order: number[] = [];
    const calls = Array.from({ length: 4 }, (_, i) => follower.answer({ name: "commitments", table: 0, height: 1 }, call).then(() => void order.push(i)));
    await tick();
    // The compiles are held: no call went in.
    expect(entered).toEqual([]);
    hold.resolve();
    const prepared = await preparing;
    await Promise.all(calls);
    expect(order).toEqual([0, 1, 2, 3]);
    expect(entered).toEqual([0, 1, 2, 3]);
    follower.publish(prepared);
    follower.close();
  });

  it("keeps its limit at a publication: the calls inside answer the height they read, the waiting ones are refused as gone", async () => {
    const chain = new TestChain("admit", SHIELDED_NAMES, 1).grow(1);
    const compile = deferred();
    const compiling = deferred();
    let holding = false;
    const slow = deferred();
    let inside = 0;
    let most = 0;
    const engine = new StandInEngine({
      profile: p,
      compileHook: () => {
        if (!holding) return undefined;
        compiling.resolve();
        return compile.promise;
      },
      answerHook: async () => {
        most = Math.max(most, ++inside);
        await slow.promise;
        inside--;
      },
    });
    const gate = new AnswerGate({ limit: 2 });
    const follower = await startFollower(chain, engine, p, { gate });
    const call = requestsFor(p, 256);
    const before = await referenceAnswers(chain, viewsOf(follower), 1, call);
    const outcome = (answer: Promise<Uint8Array>): Promise<string> =>
      answer.then(
        (bytes) => Buffer.from(bytes).toString("hex"),
        (error: unknown) => (error instanceof HeightLeft ? "gone" : `failed: ${String(error)}`),
      );
    const first = outcome(follower.answer({ name: "commitments", table: 0, height: 1 }, call));
    holding = true;
    const preparing = follower.prepare(2, chain.changesAt(2));
    await compiling.promise;
    const waiting = Array.from({ length: 4 }, () => outcome(follower.answer({ name: "commitments", table: 0, height: 1 }, call)));
    expect(gate.state()).toEqual({ limit: 2, inside: 1, waiting: 4, blocks: 1 });
    compile.resolve();
    const prepared = await preparing;
    // The compiles' end let one more in, to the limit.
    expect(gate.state()).toEqual({ limit: 2, inside: 2, waiting: 3, blocks: 0 });
    follower.publish(prepared);
    expect(gate.state()).toEqual({ limit: 2, inside: 2, waiting: 0, blocks: 0 });
    slow.resolve();
    expect(await first).toBe(before.get("commitments/0"));
    expect(await Promise.all(waiting)).toEqual([before.get("commitments/0"), "gone", "gone", "gone"]);
    expect(most).toBe(2);
    follower.close();
  });

  it("does not hold a table a device answers", async () => {
    const chain = new TestChain("device", SHIELDED_NAMES, 1).grow(1);
    const hold = deferred();
    let holding = false;
    let entered = 0;
    const engine = new StandInEngine({
      profile: p,
      backend: "device",
      compileHook: () => (holding ? hold.promise : undefined),
      answerHook: () => void entered++,
    });
    const follower = await startFollower(chain, engine, p, { gate: new AnswerGate({ limit: 1 }) });
    holding = true;
    const preparing = follower.prepare(2, chain.changesAt(2));
    await tick();
    const call = requestsFor(p, 256);
    await Promise.all(Array.from({ length: 3 }, () => follower.answer({ name: "commitments", table: 0, height: 1 }, call)));
    expect(entered).toBe(3);
    expect(follower.gate.state()).toMatchObject({ inside: 0, waiting: 0, blocks: 1 });
    hold.resolve();
    follower.publish(await preparing);
    follower.close();
  });

  it("reads a table's backend at each call: a table whose device failed goes through the gate", async () => {
    const chain = new TestChain("device-lost", SHIELDED_NAMES, 1).grow(1);
    let backend = "device";
    const hold = deferred();
    const compiling = deferred();
    let holding = false;
    let entered = 0;
    const engine = new StandInEngine({
      profile: p,
      get backend() {
        return backend;
      },
      compileHook: () => {
        if (!holding) return undefined;
        compiling.resolve();
        return hold.promise;
      },
      answerHook: () => void entered++,
    });
    const follower = await startFollower(chain, engine, p, { gate: new AnswerGate({ limit: 1 }) });
    holding = true;
    const preparing = follower.prepare(2, chain.changesAt(2));
    await compiling.promise;
    const call = requestsFor(p, 256);
    await follower.answer({ name: "commitments", table: 0, height: 1 }, call);
    expect(entered).toBe(1);
    // The device failed: the CPU answers the table from now on, so its calls wait at the gate while a block compiles.
    backend = "cpu";
    const waiting = follower.answer({ name: "commitments", table: 0, height: 1 }, call);
    await tick();
    expect(entered).toBe(1);
    expect(follower.gate.state()).toMatchObject({ waiting: 1, blocks: 1 });
    hold.resolve();
    follower.publish(await preparing);
    await waiting;
    expect(entered).toBe(2);
    follower.close();
  });

  it("is one gate for both sync modules: at one's publication its calls go in up to the limit while the other compiles", async () => {
    const gate = new AnswerGate({ limit: 2 });
    const a = {};
    const b = {};
    // Module b's block compiles: nobody goes in.
    gate.blockStarted();
    const order: string[] = [];
    const hold = deferred();
    const one = gate.run(a, async () => {
      order.push("a1");
      await hold.promise;
    });
    const two = gate.run(b, async () => void order.push("b1"));
    const three = gate.run(a, () => {
      throw new Error("at once");
    });
    const four = gate.run(a, async () => void order.push("a3"));
    expect(gate.state()).toEqual({ limit: 2, inside: 0, waiting: 4, blocks: 1 });
    // Module a publishes: its first two go in (the second throws at once and leaves), the third is refused.
    gate.published(a, () => new Error("gone"));
    expect(order).toEqual(["a1"]);
    await expect(three).rejects.toThrow(/at once/);
    await expect(four).rejects.toThrow(/gone/);
    expect(gate.state()).toEqual({ limit: 2, inside: 1, waiting: 1, blocks: 1 });
    gate.published(a, () => new Error("never"));
    gate.blockEnded();
    await two;
    expect(order).toEqual(["a1", "b1"]);
    hold.resolve();
    await one;
    await tick();
    expect(gate.state()).toEqual({ limit: 2, inside: 0, waiting: 0, blocks: 0 });
    expect(() => gate.blockEnded()).toThrow(/had not started/);
  });
});
