import { describe, expect, it } from "vitest";

import {
  badCall,
  callLayout,
  chainChanged,
  DEFAULT_RETRY_AFTER,
  eraChanged,
  heightAhead,
  heightGone,
  type Manifest,
  notFound,
  notReady,
  type Refusal,
  REFUSALS,
  Refused,
  resolveHeight,
  servedState,
  type ServedState,
} from "../../../src/private-sync/tables/index.js";
import { dustMainnet, patched, shieldedMainnet } from "./manifests.js";

const LATEST = 3_605_000;
const GENESIS = shieldedMainnet().genesis;
const OTHER_GENESIS = "f".repeat(64);

/** The manifests of heights [from, to], each the vector manifest at that height (a `changed` height kept at most it). */
function window(manifest: Manifest, from: number, to: number): Manifest[] {
  return Array.from({ length: to - from + 1 }, (_, i) => {
    const height = from + i;
    const names = Object.fromEntries(
      Object.entries(manifest.names)
        .filter(([, entry]) => entry.changed !== undefined)
        .map(([name, entry]) => [name, { changed: entry.changed!.map((heights) => heights.map((h) => Math.min(h, height))) }]),
    );
    return patched(manifest, { top: { height, oldestHeight: from }, names });
  });
}

/** A state of `module` serving [latest − size + 1, latest]. */
const shieldedState = (size = 20, latest = LATEST): ServedState =>
  servedState({ module: "mod-shielded", genesis: GENESIS, prefix: "/mod-shielded", manifests: window(shieldedMainnet(), latest - size + 1, latest) });
const dustState = (eraFirstHeight?: number): ServedState =>
  servedState({ module: "mod-dust", genesis: GENESIS, prefix: "/mod-dust", manifests: window(dustMainnet(), LATEST - 19, LATEST), ...(eraFirstHeight === undefined ? {} : { eraFirstHeight }) });
const startingState = (): ServedState => servedState({ module: "mod-shielded", genesis: GENESIS, prefix: "/mod-shielded", manifests: [] });

/** The refusal `resolveHeight` throws, or the manifest's height when it answers. */
function resolved(state: ServedState, height: number, genesis?: string): Refusal | number {
  try {
    return resolveHeight(state, { height, ...(genesis === undefined ? {} : { genesis }) }).height;
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    throw error;
  }
}
const code = (r: Refusal | number) => (typeof r === "number" ? r : r.code);

describe("the refusals as data", () => {
  it("give each code its status, the core's kind and its header, in the order a height is checked", () => {
    expect(REFUSALS.map((r) => [r.code, r.status, r.kind, r.header ?? null, r.body])).toEqual([
      ["not-ready", 503, "unavailable", "retry-after", true],
      ["chain-changed", 410, "failed-precondition", null, true],
      ["era-changed", 410, "failed-precondition", null, true],
      ["height-gone", 410, "out-of-range", null, true],
      ["height-ahead", 409, "unavailable", "retry-after", true],
      ["bad-call", 400, "invalid-argument", null, true],
      ["not-found", 404, "not-found", null, false],
    ]);
    expect(Object.isFrozen(REFUSALS)).toBe(true);
    expect(DEFAULT_RETRY_AFTER).toEqual({ heightAhead: 2, notReady: 5 });
  });
});

describe("one constructor per code", () => {
  const state = shieldedState();
  const body = (c: string, message: string) => ({ code: c, message, latest: LATEST, manifest: "/mod-shielded/3605000/manifest" });

  it("not-ready: 503 with Retry-After, latest null and the latest-manifest route", () => {
    const r = notReady(startingState());
    expect(r).toEqual({
      status: 503,
      code: "not-ready",
      kind: "unavailable",
      message: "no height is published yet since the server started: ask again later",
      headers: { "retry-after": "5" },
      body: { code: "not-ready", message: "no height is published yet since the server started: ask again later", latest: null, manifest: "/mod-shielded/manifest" },
    });
    expect(Object.keys(r.body!)).toEqual(["code", "message", "latest", "manifest"]);
    expect(notReady(startingState(), { notReady: 30 }).headers).toEqual({ "retry-after": "30" });
    expect(Object.isFrozen(r) && Object.isFrozen(r.body) && Object.isFrozen(r.headers)).toBe(true);
  });

  it("height-gone, height-ahead, chain-changed: the latest height and its manifest route", () => {
    const gone = "the height has left this server's window, 3604981 to 3605000: read the manifest of height 3605000 and ask again";
    expect(heightGone(state)).toEqual({ status: 410, code: "height-gone", kind: "out-of-range", message: gone, headers: {}, body: body("height-gone", gone) });
    const ahead = "the height is not served yet; the latest is 3605000: ask again later";
    expect(heightAhead(state)).toEqual({ status: 409, code: "height-ahead", kind: "unavailable", message: ahead, headers: { "retry-after": "2" }, body: body("height-ahead", ahead) });
    expect(heightAhead(state, { heightAhead: 0 }).headers).toEqual({ "retry-after": "0" });
    const chain = "this server serves another chain: drop every file and sync again from the manifest of height 3605000";
    expect(chainChanged(state)).toEqual({ status: 410, code: "chain-changed", kind: "failed-precondition", message: chain, headers: {}, body: body("chain-changed", chain) });
  });

  it("era-changed names the era's first height", () => {
    const r = eraChanged(dustState());
    expect([r.status, r.code, r.kind]).toEqual([410, "era-changed", "failed-precondition"]);
    expect(r.message).toBe(
      "the height is before the ledger era this server serves, which starts at 3346139: drop the Dust files and sync again from the manifest of height 3605000",
    );
    expect(r.body).toEqual({ code: "era-changed", message: r.message, latest: LATEST, manifest: "/mod-dust/3605000/manifest" });
  });

  it("bad-call: the call's length when the body is not one call, or the scheme's refusal", () => {
    const m = shieldedMainnet();
    const byLength = badCall(state, callLayout(m, "commitments"));
    expect([byLength.status, byLength.code, byLength.kind, byLength.headers]).toEqual([400, "bad-call", "invalid-argument", {}]);
    expect(byLength.message).toBe(
      "the body is not one padded call of this name at this height: 32 requests of 40228 bytes, 1287296 in all; the latest height is 3605000",
    );
    expect(badCall(state).message).toBe("a request of the call is not one the scheme answers at this height; the latest height is 3605000");
    expect(byLength.body).toEqual(body("bad-call", byLength.message));
  });

  it("not-found: 404 with no body of its own, for a name, a table or a block", () => {
    for (const [what, message] of [
      ["name", "this module serves no table of that name at this height"],
      ["table", "that name has no such table at this height"],
      ["block", "that table serves no such column block at this height"],
    ] as const) {
      expect(notFound(state, what)).toEqual({ status: 404, code: "not-found", kind: "not-found", message, headers: {} });
    }
  });

  it("refuses a Retry-After that is not whole seconds, and a refusal that needs a height before the first", () => {
    expect(() => notReady(startingState(), { notReady: 1.5 })).toThrow(RangeError);
    expect(() => heightAhead(state, { heightAhead: -1 })).toThrow(RangeError);
    for (const make of [heightGone, chainChanged, eraChanged, (s: ServedState) => badCall(s), (s: ServedState) => heightAhead(s)]) {
      expect(() => make(startingState())).toThrow("mod-shielded has no height published: only not-ready can be answered");
    }
  });
});

describe("resolveHeight", () => {
  it("answers the oldest and the latest height and every height between, with that height's manifest", () => {
    const state = shieldedState();
    for (let h = LATEST - 19; h <= LATEST; h++) expect(resolved(state, h)).toBe(h);
    expect(resolveHeight(state, { height: LATEST, genesis: GENESIS }).height).toBe(LATEST);
  });

  it("refuses oldest − 1 and the height a window of 20 has just left as height-gone, latest + 1 as height-ahead", () => {
    const state = shieldedState();
    expect(code(resolved(state, LATEST - 20))).toBe("height-gone");
    expect(code(resolved(state, 0))).toBe("height-gone");
    expect(code(resolved(state, LATEST + 1))).toBe("height-ahead");
    expect(code(resolved(state, Number.MAX_SAFE_INTEGER))).toBe("height-ahead");
    // One height later the window has moved: the old oldest is gone.
    expect(code(resolved(shieldedState(20, LATEST + 1), LATEST - 19))).toBe("height-gone");
  });

  it("with a window of one height (just after a start) answers that height only", () => {
    const state = shieldedState(1);
    expect([state.oldest, state.latest]).toEqual([LATEST, LATEST]);
    expect([LATEST - 1, LATEST, LATEST + 1].map((h) => code(resolved(state, h)))).toEqual(["height-gone", LATEST, "height-ahead"]);
  });

  it("with no height published refuses every request as not-ready, whatever its height or genesis", () => {
    const state = startingState();
    for (const [height, genesis] of [[0, undefined], [LATEST, undefined], [LATEST, OTHER_GENESIS], [Number.MAX_SAFE_INTEGER, GENESIS]] as const) {
      const r = resolved(state, height, genesis) as Refusal;
      expect([r.code, r.status, r.body?.latest, r.body?.manifest, r.headers]).toEqual(["not-ready", 503, null, "/mod-shielded/manifest", { "retry-after": "5" }]);
    }
    expect((resolved(state, 1) as Refusal).headers).toEqual({ "retry-after": "5" });
    expect(() => resolveHeight(state, { height: 1 }, { notReady: 9 })).toThrow(Refused);
  });

  it("refuses another genesis as chain-changed before the height, and takes the server's own or none", () => {
    const state = shieldedState();
    expect(code(resolved(state, LATEST, OTHER_GENESIS))).toBe("chain-changed");
    expect(code(resolved(state, 0, OTHER_GENESIS))).toBe("chain-changed");
    expect(code(resolved(state, LATEST + 5, OTHER_GENESIS))).toBe("chain-changed");
    expect(code(resolved(state, LATEST, GENESIS))).toBe(LATEST);
    expect(code(resolved(state, LATEST))).toBe(LATEST);
  });

  it("refuses a Dust height below the era's first as era-changed, not height-gone; mod-shielded never answers era-changed", () => {
    const era = LATEST - 5;
    const dust = dustState(era);
    expect(dust.eraFirstHeight).toBe(era);
    expect(code(resolved(dust, era - 1))).toBe("era-changed");
    expect(code(resolved(dust, LATEST - 19))).toBe("era-changed");
    expect(code(resolved(dust, 0))).toBe("era-changed");
    expect(code(resolved(dust, era))).toBe(era);
    expect(code(resolved(dust, LATEST + 1))).toBe("height-ahead");
    // By default the era is the latest manifest's.
    expect(dustState().eraFirstHeight).toBe(3_346_139);
    expect(code(resolved(dustState(), 3_346_138))).toBe("era-changed");
    // A shielded state carries no era, and a stray one is never read.
    const shielded: ServedState = { ...shieldedState(), eraFirstHeight: LATEST };
    expect(code(resolved(shielded, LATEST - 1))).toBe(LATEST - 1);
    expect(shieldedState().eraFirstHeight).toBeUndefined();
  });

  it("says nothing in a message of what the request sent", () => {
    const state = shieldedState();
    for (const height of [1_234_567, 9_876_543]) {
      const r = resolved(state, height, height === 1_234_567 ? OTHER_GENESIS : undefined) as Refusal;
      expect(r.message).not.toContain(String(height));
      expect(r.message).not.toContain(OTHER_GENESIS);
      expect(JSON.stringify(r.body)).not.toContain(String(height));
    }
  });

  it("is a failure of the server for a height inside the window with no manifest, and refuses a height that is no count", () => {
    const state = shieldedState();
    const holed: ServedState = { ...state, manifest: (h) => (h === LATEST - 3 ? undefined : state.manifest(h)) };
    expect(() => resolveHeight(holed, { height: LATEST - 3 })).toThrow("mod-shielded has no manifest of height 3604997, inside its window 3604981 to 3605000");
    expect(() => resolveHeight({ ...state, manifest: () => shieldedMainnet() }, { height: LATEST - 3 })).toThrow(/no manifest of height 3604997/);
    for (const height of [-1, 1.5, Number.NaN]) expect(() => resolveHeight(state, { height })).toThrow(RangeError);
  });

  it("throws a Refused, an Error whose message is the refusal's", () => {
    let thrown: unknown;
    try {
      resolveHeight(shieldedState(), { height: 0 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toBeInstanceOf(Refused);
    expect((thrown as Refused).name).toBe("Refused");
    expect((thrown as Refused).message).toBe((thrown as Refused).refusal.message);
  });
});

describe("servedState", () => {
  it("builds the window's state from its manifests", () => {
    const state = shieldedState(3);
    expect([state.module, state.genesis, state.oldest, state.latest]).toEqual(["mod-shielded", GENESIS, LATEST - 2, LATEST]);
    expect(state.manifest(LATEST - 1)?.height).toBe(LATEST - 1);
    expect(state.manifest(LATEST - 3)).toBeUndefined();
    expect([state.manifestRoute(), state.manifestRoute(LATEST)]).toEqual(["/mod-shielded/manifest", "/mod-shielded/3605000/manifest"]);
    expect(Object.isFrozen(state)).toBe(true);
    const empty = startingState();
    expect([empty.latest, empty.oldest, "latest" in empty]).toEqual([undefined, undefined, false]);
  });

  it("refuses a manifest of another module or genesis, and two of one height", () => {
    const m = shieldedMainnet();
    const build = (manifests: Manifest[], module: "mod-shielded" | "mod-dust" = "mod-shielded", genesis = GENESIS) => () =>
      servedState({ module, genesis, prefix: "/x", manifests });
    expect(build([m], "mod-dust")).toThrow("a manifest of mod-shielded is not one of mod-dust");
    expect(build([m], "mod-shielded", OTHER_GENESIS)).toThrow("the manifest of height 3605000 is of another genesis");
    expect(build([m, m])).toThrow("two manifests of height 3605000");
  });
});
