import { describe, expect, it } from "vitest";
import type { ReadHandle } from "../../../src/db/api.js";
import { HoldingsHub } from "../../../src/features/confidential-holdings/hub.js";
import { HoldingsRefusal } from "../../../src/features/confidential-holdings/source.js";
import { fakeSource } from "./fake-source.js";

const READ = {} as ReadHandle;
const LIMITS = { maxSessions: 2, idleSeconds: 60, maxCredentials: 2 };

function hub(now: () => number = () => 0) {
  const h = new HoldingsHub(LIMITS, now);
  h.register(fakeSource());
  h.register(fakeSource("other"));
  return h;
}

const refusal = async (work: Promise<unknown>) => {
  const error = await work.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(HoldingsRefusal);
  return error as HoldingsRefusal;
};

describe("the holdings hub", () => {
  it("opens a session, reads each source's holdings with the account it opened, and closes it", async () => {
    const h = hub();
    const { token, expiresAt } = await h.open([{ source: "fake", credential: "a" }, { source: "other", credential: "b" }], READ, 10n);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toEqual(new Date(60_000));
    expect((await h.holdings(token, READ, 10n)).map((x) => [x.source, x.asset, x.amount])).toEqual([
      ["fake", "fake:a", 11n],
      ["other", "other:b", 11n],
    ]);
    expect((await h.holdings(token, READ, 12n, "other")).map((x) => [x.asset, x.amount])).toEqual([["other:b", 14n]]);
    expect(h.close(token)).toBe(true);
    expect(h.close(token)).toBe(false);
    expect((await refusal(h.holdings(token, READ, 10n))).code).toBe("unknown-session");
  });

  it("refuses an unknown source, a credential its source does not read, or one it opens no account for, naming no secret", async () => {
    const h = hub();
    expect((await refusal(h.open([{ source: "nope", credential: "a" }], READ, 1n))).code).toBe("unknown-source");
    const invalid = await refusal(h.open([{ source: "fake", credential: "a" }, { source: "fake", credential: "bad" }], READ, 1n));
    expect([invalid.code, invalid.message]).toEqual(["invalid-credential", "credential 1 is not a fake credential"]);
    expect((await refusal(h.open([{ source: "fake", credential: "missing" }], READ, 1n))).code).toBe("no-account");
    expect((await refusal(h.open([], READ, 1n))).code).toBe("credential-count");
    const three = ["a", "b", "c"].map((credential) => ({ source: "fake", credential }));
    expect((await refusal(h.open(three, READ, 1n))).code).toBe("credential-count");
    expect(h.size).toBe(0);
  });

  it("closes a session left unused for idleSeconds, and keeps one in use open", async () => {
    let now = 0;
    const h = hub(() => now);
    const used = await h.open([{ source: "fake", credential: "a" }], READ, 1n);
    const idle = await h.open([{ source: "fake", credential: "b" }], READ, 1n);
    now = 50_000;
    await h.holdings(used.token, READ, 1n);
    now = 100_000;
    await h.holdings(used.token, READ, 1n);
    expect((await refusal(h.holdings(idle.token, READ, 1n))).code).toBe("unknown-session");
    expect(h.size).toBe(1);
  });

  it("refuses a session past maxSessions until one closes or expires", async () => {
    let now = 0;
    const h = hub(() => now);
    const first = await h.open([{ source: "fake", credential: "a" }], READ, 1n);
    await h.open([{ source: "fake", credential: "b" }], READ, 1n);
    const full = await refusal(h.open([{ source: "fake", credential: "c" }], READ, 1n));
    expect([full.kind, full.code]).toEqual(["resource-exhausted", "sessions-full"]);
    h.close(first.token);
    await h.open([{ source: "fake", credential: "c" }], READ, 1n);
    now = 60_000;
    await h.open([{ source: "fake", credential: "d" }], READ, 1n);
    expect(h.size).toBe(1);
  });

  it("takes sources until the first request, each once, by a name of lowercase letters, digits and hyphens", () => {
    const h = new HoldingsHub(LIMITS);
    h.register(fakeSource("oz-cft"));
    expect(() => h.register(fakeSource("oz-cft"))).toThrow("registered twice");
    expect(() => h.register(fakeSource("Bad_Name"))).toThrow("lowercase letters");
    expect(h.sources()).toEqual(["oz-cft"]);
    expect(() => h.register(fakeSource("late"))).toThrow("after the first request");
  });
});
