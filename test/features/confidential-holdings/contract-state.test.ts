import { describe, expect, it } from "vitest";
import type { ContractStateRef } from "../../../src/backbone/core-contract-states/read.js";
import type { ReadHandle } from "../../../src/db/api.js";
import { type ContractStateStore, contractStateCache } from "../../../src/features/confidential-holdings/contract-state.js";
import type { StateValueLike } from "../../../src/standards/oz-cft/state.js";

const READ = {} as ReadHandle;
const CONTRACT = `0x${"ab".repeat(32)}`;
const OTHER = `0x${"cd".repeat(32)}`;

/** A store whose state is recorded at `recorded(height)` and is that height; loads are counted and can be made to fail. */
function storeOf(recorded: (height: bigint) => bigint | null) {
  const loads: bigint[] = [];
  let fail = false;
  const store: ContractStateStore = {
    async locate(_read, _address, height) {
      const at = recorded(height);
      return at === null ? null : ({ height: at, ledger: "v9", key: new Uint8Array(32) } as ContractStateRef);
    },
    async load(_read, ref, decode) {
      loads.push(ref.height);
      await Promise.resolve();
      if (fail) throw new Error("load failed");
      return decode({ height: ref.height } as unknown as StateValueLike);
    },
  };
  const cache = contractStateCache((contract, state) => ({ contract, height: (state as unknown as { height: bigint }).height }), store);
  return {
    read: (height: bigint, contract = CONTRACT) => cache(READ, contract, height),
    loads,
    failing: (value: boolean) => {
      fail = value;
    },
  };
}

describe("the contract state cache", () => {
  it("loads a state once while its contract's recorded height stays the same", async () => {
    // The state changes at 10 and at 20.
    const t = storeOf((h) => (h < 10n ? null : h < 20n ? 10n : 20n));
    expect(await t.read(5n)).toBeNull();
    const first = await t.read(11n);
    expect(first).toEqual({ height: 10n, value: { contract: CONTRACT, height: 10n } });
    expect((await t.read(15n))?.value).toBe(first?.value);
    await t.read(21n);
    await t.read(25n);
    expect(t.loads).toEqual([10n, 20n]);
  });

  it("keeps a state per contract", async () => {
    const t = storeOf(() => 10n);
    expect((await t.read(10n, OTHER))?.value.contract).toBe(OTHER);
    await t.read(10n);
    await t.read(10n, OTHER);
    expect(t.loads).toEqual([10n, 10n]);
  });

  it("shares a load in flight between concurrent reads", async () => {
    const t = storeOf(() => 10n);
    const [a, b] = await Promise.all([t.read(10n), t.read(10n)]);
    expect(a?.value).toBe(b?.value);
    expect(t.loads).toEqual([10n]);
  });

  it("keeps the newest state when an older height is read", async () => {
    const t = storeOf((h) => h);
    await t.read(20n);
    await t.read(10n);
    await t.read(20n);
    expect(t.loads).toEqual([20n, 10n]);
  });

  it("does not keep a failed load", async () => {
    const t = storeOf(() => 10n);
    t.failing(true);
    await expect(t.read(10n)).rejects.toThrow("load failed");
    t.failing(false);
    expect(await t.read(10n)).not.toBeNull();
    expect(t.loads).toEqual([10n, 10n]);
  });
});
