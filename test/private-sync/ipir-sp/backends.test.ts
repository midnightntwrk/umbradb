import { createRequire } from "node:module";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { responseBytes } from "../../../src/private-sync/ipir-sp/client/index.js";
import {
  type IpirSpAddon,
  type IpirSpBackendReport,
  type IpirSpBackends,
  IpirSpError,
  type IpirSpFault,
  type IpirSpTable,
} from "../../../src/private-sync/ipir-sp/index.js";
import {
  ADDON_FILE,
  addonOrSkip,
  backendsOf,
  deviceOf,
  GPU_REQUIRED,
  required,
  rowOf,
  rowsRead,
  tableCells,
  wallet,
  warnings,
  withSwitches,
} from "./helpers.js";

/**
 * The answer backends through the add-on: the probe's report, a setting that forces a backend, a probe that fails
 * (no adapter, answers that differ), and every failure of the GPU ending on the CPU with the CPU's bytes and the
 * reason in `info()` and in the call's warnings. The probes after the first are `testing.probeAgain`, which replaces
 * the process's backends (each test file runs in a process of its own); the file ends on the default setting again.
 * The GPU's tests run on one device backend, the first of those tested (`helpers.ts`: `metal` on a Mac, `wgpu`
 * elsewhere or when `UMBRADB_IPIR_SP_BACKENDS` names it), probed with that backend and the CPU as the setting. They are
 * skipped, with the probe's reason, where no device backend passed it, and fail there instead with
 * `UMBRADB_IPIR_SP_GPU_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const RING = 2048;
const MATRIX_BYTES = 2048 * 4096 * 4;
const first = addon === undefined ? undefined : await addon.backends();

/** The report's entry of backend `name`. */
const named = (report: IpirSpBackends | undefined, name: string): IpirSpBackendReport | undefined =>
  report?.backends.find((b) => b.name === name);
/** The device backend the GPU's tests run on, and the setting they probe: it, then the CPU. */
const TESTED = await backendsOf(addon);
const DEVICE = deviceOf(TESTED);
const GPU = DEVICE !== undefined;
const SETTING = { backends: [DEVICE ?? "cpu", "cpu"] };
/** Whether the add-on was built with the GPU backend; without it the probe reports `wgpu` as not built. */
const BUILT = addon?.about.features.includes("wgpu") ?? false;
const NO_WGPU = BUILT ? "failed (no GPU adapter" : "not-built (";
/**
 * The native backends this add-on does not build, with the probe's reason: `cuda` without its feature (`build.sh native`
 * adds it where it finds NVRTC), and `metal` off macOS.
 */
const NOT_BUILT: [string, string][] = [];
if (addon !== undefined && !addon.about.backends.includes("cuda")) {
  NOT_BUILT.push(["cuda", "this add-on was built without the Cargo feature `cuda-13` or `cuda-12`"]);
}
if (addon !== undefined && !addon.about.backends.includes("metal")) {
  NOT_BUILT.push([
    "metal",
    process.platform === "darwin"
      ? "this add-on was built without the Cargo feature `metal`"
      : "this add-on has no Metal backend",
  ]);
}

/**
 * The device backends that compile a table's column blocks on the GPU (a block compiled alone or prepared) and install
 * them there from their copies on the GPU: their steps copy nothing from the host. `wgpu` compiles where its device was
 * opened with the block build's workgroups (1,024 invocations, 32 KB of workgroup memory): every adapter these tests
 * run on, the software adapter included.
 */
const COMPILES_ON_THE_GPU: readonly string[] = ["cuda", "metal", "wgpu"];

/** The add-on's test-only hold of its pool work. */
interface Hooks {
  testHold(options: { answers?: string; probe?: string }): void;
  testHolds(): { answersWaiting: number; probeWaiting: number };
  backends(): { picked?: string | null } | null;
}

const hooks = (): Hooks => createRequire(import.meta.url)(ADDON_FILE) as Hooks;

/** Waits, yielding to the event loop, until `done()` holds. */
async function until(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`waited a minute for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe.skipIf(addon === undefined)(`the answer backends${skip}`, () => {
  const ipir = addon as IpirSpAddon;
  afterAll(async () => {
    await ipir.testing.probeAgain(withSwitches());
  });
  afterEach(() => hooks().testHold({ answers: "run", probe: "run" }));

  /** A table of `rows` × `cols` on the CPU and the bytes it answers `rowsRead` with, to compare others with. */
  async function reference(rows: number, cols: number, salt: number) {
    const cells = tableCells(rows, cols, salt);
    const cpu = (await ipir.build({ rows, capacity: cols / RING, cells, backend: "cpu" })).table;
    const w = await wallet({ rows, cols, masks: cpu.publishedMasks().bytes });
    const call = w.call(rowsRead(rows));
    const expected = await cpu.respond(call.bytes);
    return { cells, cpu, w, call, expected };
  }

  it.runIf(GPU_REQUIRED)("every device backend the add-on has passed the probe, as UMBRADB_IPIR_SP_GPU_REQUIRED asks", () => {
    const devices = ipir.about.backends.filter((b) => required(ipir, b));
    expect(devices.length).toBeGreaterThan(0);
    for (const name of devices) expect(["picked", "usable"]).toContain(named(first, name)?.state);
    expect(named(first, devices[0]!)).toMatchObject({ state: "picked" });
  });

  it("the probe reports every backend, the one picked and why the others are not", () => {
    const report = first!;
    expect(report.order).toEqual(["cuda", "metal", "wgpu", "cpu"]);
    expect(report.backends.map((b) => b.name)).toEqual(["cuda", "metal", "wgpu", "cpu"]);
    for (const [name, reason] of NOT_BUILT) expect(named(report, name)).toMatchObject({ state: "not-built", reason });
    // The first device backend that passed is picked (`metal` before `wgpu` on a Mac), the CPU where none did.
    const passed = report.backends.filter((b) => b.name !== "cpu" && (b.state === "picked" || b.state === "usable"));
    const picked = passed[0]?.name ?? "cpu";
    expect(report.picked).toBe(picked);
    expect(report.log[0]).toMatch(
      new RegExp(`^IPIR\\+SP answers are made by the ${picked} backend .*\\(setting cuda,metal,wgpu,cpu\\)$`),
    );
    for (const device of passed) {
      expect(device.adapter).toEqual(expect.any(String));
      expect(device.limits?.maxBufferSize).toBeGreaterThanOrEqual(1 << 28);
      expect(device.probeMs).toBeGreaterThan(0);
    }
    if (picked !== "cpu") {
      expect(named(report, "cpu")!.state).toBe("usable");
      expect(report.warnings).toEqual([]);
    }
    for (const name of addon!.about.backends.filter((b) => b !== "cpu" && !passed.some((p) => p.name === b))) {
      expect(named(report, name)).toMatchObject({ state: "failed", reason: expect.any(String) });
    }
  });

  it("refuses settings that differ from the process's, and badly formed ones", async () => {
    const { load } = await import("../../../src/private-sync/ipir-sp/index.js");
    const other = load({ path: ipir.path, backends: ["cpu"] });
    await expect(other.backends()).rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("one setting") });
    await expect(ipir.testing.probeAgain(withSwitches({ backends: ["abacus"] }))).rejects.toMatchObject({ kind: "invalid" });
    expect(() => load({ path: ipir.path, memoryBudget: -1 })).toThrow(IpirSpError);
    expect(() => load({ path: ipir.path, backends: "cpu" as unknown as string[] })).toThrow(/list of names/);
  });

  it("takes a load that spells out the default list of backends as the setting that named none", async () => {
    const { load } = await import("../../../src/private-sync/ipir-sp/index.js");
    const spelled = load({ path: ipir.path, ...withSwitches({ backends: ["cuda", "metal", "wgpu", "cpu"] }) });
    expect((await spelled.backends()).picked).toBe(first!.picked);
  });

  it("a probe in progress holds no one: the report answers at once, and builds asked for meanwhile end after it", async () => {
    const rows = 2048;
    const cells = tableCells(rows, RING, 17);
    hooks().testHold({ probe: "hold" });
    const probing = ipir.testing.probeAgain(withSwitches());
    await until(() => hooks().testHolds().probeWaiting === 1, "the probe held at its start");
    // The JavaScript thread asks for the report during the probe: what was probed before, at once.
    expect(hooks().backends()).toMatchObject({ picked: first!.picked });
    expect((await ipir.backends()).picked).toBe(first!.picked);
    // Builds on both pools, asked for during the probe: each waits for it on its pool, and none ends before it.
    let ended = 0;
    const builds = (["build", "main"] as const).map((pool) =>
      ipir.build({ rows, capacity: 1, cells, pool }).then((built) => {
        ended++;
        return built;
      }),
    );
    await until(
      () => ipir.pools().build.running === 1 && ipir.pools().main.running === 1,
      "both builds started on their pools",
    );
    expect(ended).toBe(0);
    hooks().testHold({ probe: "run" });
    expect((await probing).picked).toBe(first!.picked);
    for (const { table, pool } of await Promise.all(builds)) {
      expect(table.info()).toMatchObject({ pool, backend: first!.picked });
      table.release();
    }
  });

  it("a forced cpu opens no device; wgpu,cpu without an adapter answers on the CPU with the reason", async () => {
    let report = await ipir.testing.probeAgain(withSwitches({ backends: ["cpu"] }));
    expect(report.picked).toBe("cpu");
    expect(report.backends.map((b) => b.state)).toEqual(["not-listed", "not-listed", "not-listed", "picked"]);
    expect(named(report, "wgpu")!.adapter).toBeNull();
    report = await ipir.testing.probeAgain(withSwitches({ backends: ["wgpu", "cpu"], testing: { noAdapter: true } }));
    expect(report.picked).toBe("cpu");
    if (BUILT) {
      expect(named(report, "wgpu")).toMatchObject({ state: "failed", reason: expect.stringContaining("no GPU adapter") });
      expect(report.warnings[0]).toContain("the wgpu answer backend failed its probe");
    } else {
      expect(named(report, "wgpu")).toMatchObject({ state: "not-built" });
    }
    const { cells, cpu, w, call, expected } = await reference(2048, RING, 3);
    const { table } = await ipir.build({ rows: 2048, capacity: 1, cells });
    expect(table.info()).toMatchObject({ backend: "cpu", backendReason: null, deviceBytes: 0 });
    expect(Buffer.compare(await table.respond(call.bytes), expected)).toBe(0);
    call.decode(expected).forEach((row, i) => expect(row).toEqual(rowOf(cells, 2048, rowsRead(2048)[i]!)));
    for (const t of [table, cpu]) t.release();
    w.free();
  });

  it("wgpu alone without an adapter: the process has no backend and refuses to build", async () => {
    const report = await ipir.testing.probeAgain(withSwitches({ backends: ["wgpu"], testing: { noAdapter: true } }));
    expect(report.picked).toBeNull();
    expect(report.log[0]).toContain("no IPIR+SP answer backend of the setting wgpu passed its probe");
    await expect(ipir.build({ rows: 2048, capacity: 1, cells: tableCells(2048, RING) })).rejects.toMatchObject({
      kind: "unavailable",
      message: expect.stringContaining(`wgpu: ${NO_WGPU}`),
    });
  });

  it("a native backend this add-on does not build is not-built and the next listed answers; listed alone, nothing is built", async () => {
    for (const [name, reason] of NOT_BUILT) {
      let report = await ipir.testing.probeAgain(withSwitches({ backends: [name, "cpu"] }));
      expect(report.picked).toBe("cpu");
      expect(named(report, name)).toMatchObject({ state: "not-built", reason, adapter: null, probeMs: null });
      expect(named(report, "wgpu")).toMatchObject({ state: "not-listed" });
      expect(report.log).toEqual([`IPIR+SP answers are made by the cpu backend (setting ${name},cpu)`]);
      expect(report.warnings).toEqual([]);
      report = await ipir.testing.probeAgain(withSwitches({ backends: [name] }));
      expect(report.picked).toBeNull();
      const summary =
        name === "cuda"
          ? `cuda: not-built (${reason})`
          : `cuda: not-listed (not in the answer backends' setting); ${name}: not-built (${reason})`;
      await expect(ipir.build({ rows: 2048, capacity: 1, cells: tableCells(2048, RING) })).rejects.toMatchObject({
        kind: "unavailable",
        message: expect.stringContaining(`no IPIR+SP answer backend of the setting ${name} passed its probe: ${summary}`),
      });
    }
  });

  const skipped = GPU ? "" : ` (skipped: no device backend among those tested, ${TESTED.join(",")})`;
  describe.skipIf(!GPU)(`on this machine's GPU through ${DEVICE ?? "no device backend"}${skipped}`, () => {
    const device = DEVICE!;
    beforeAll(async () => {
      expect((await ipir.testing.probeAgain(withSwitches(SETTING))).picked).toBe(device);
    });

    it("a kernel with one constant changed fails the probe with answers that differ, and the CPU is picked", async () => {
      const report = await ipir.testing.probeAgain(withSwitches({ ...SETTING, testing: { kernelFault: true } }));
      expect(report.picked).toBe("cpu");
      expect(named(report, device)).toMatchObject({ state: "failed", reason: expect.stringMatching(/^answers differ from the CPU's/) });
      expect((await ipir.testing.probeAgain(withSwitches(SETTING))).picked).toBe(device);
    });

    it("a table on the GPU: its backend, its device bytes from the build to the release, the CPU's bytes", async () => {
      const before = (await ipir.backends()).deviceBytes;
      const rows = 4096;
      const { cells, cpu, w, call, expected } = await reference(rows, 2 * RING, 5);
      const { table } = await ipir.build({ rows, capacity: 3, cells });
      const deviceBytes = rows * 3 * RING * 2 + 3 * MATRIX_BYTES;
      expect(table.info()).toMatchObject({ backend: device, backendReason: null, deviceBytes });
      expect((await ipir.backends()).deviceBytes).toBe(before + deviceBytes);
      const answered = await table.answer(call.bytes);
      expect(answered).toMatchObject({ backend: device, warnings: [], deviceMs: null });
      expect(Buffer.compare(answered.answers, expected)).toBe(0);
      table.release();
      expect((await ipir.backends()).deviceBytes).toBe(before);
      cpu.release();
      w.free();
    });

    it("the JavaScript thread stays free during a call on the GPU, and 16 calls at once on two tables give the CPU's bytes", async () => {
      const rows = 4096;
      const { cells, cpu, w } = await reference(rows, 6 * RING, 7);
      const other = await reference(rows, RING, 8);
      const [a, b] = await Promise.all([
        ipir.build({ rows, capacity: 6, cells }),
        ipir.build({ rows, capacity: 1, cells: other.cells }),
      ]);
      expect([a.table.info().backend, b.table.info().backend]).toEqual([device, device]);
      const call = w.call(Array.from({ length: 32 }, (_, i) => (i * 977 + 5) % rows));
      const expected = await cpu.respond(call.bytes);
      // The call is held on a thread for device calls: meanwhile the JavaScript thread runs a timer, an immediate and
      // the add-on's synchronous calls, and the call is still unanswered. Were the call to wait on this thread, nothing
      // here would run until it was answered, and it never would be.
      hooks().testHold({ answers: "hold" });
      let settled = false;
      const pending = a.table.answer(call.bytes).then((answers) => {
        settled = true;
        return answers;
      });
      await until(() => hooks().testHolds().answersWaiting === 1, "the call held on a thread for device calls");
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(a.table.info().backend).toBe(device);
      expect(ipir.pools().main.threads).toBeGreaterThan(0);
      expect(settled).toBe(false);
      hooks().testHold({ answers: "run" });
      const answered = await pending;
      expect(answered.backend).toBe(device);
      expect(Buffer.compare(answered.answers, expected)).toBe(0);
      const all = await Promise.all(
        Array.from({ length: 16 }, (_, i) =>
          i % 2 === 0 ? a.table.respond(call.bytes) : b.table.respond(other.call.bytes),
        ),
      );
      all.forEach((answers, i) => expect(Buffer.compare(answers, i % 2 === 0 ? expected : other.expected)).toBe(0));
      for (const t of [a.table, b.table, cpu, other.cpu]) t.release();
      w.free();
      other.w.free();
    });

    it("a request the scheme refuses is refused with the same text on the CPU and on the GPU", async () => {
      const rows = 2048;
      const { cells, cpu, w, call } = await reference(rows, RING, 9);
      const { table } = await ipir.build({ rows, capacity: 1, cells });
      expect(table.info().backend).toBe(device);
      const one = call.bytes.length / 4;
      const bad = call.bytes.slice();
      bad.set(new TextEncoder().encode("RNQ1"), 2 * one);
      for (const damaged of [bad, call.bytes.subarray(0, one + 1)]) {
        const errors = await Promise.all(
          [cpu, table].map((t) => t.respond(damaged).then(() => undefined, (e: unknown) => e as IpirSpError)),
        );
        expect(errors[0]).toBeInstanceOf(IpirSpError);
        expect(errors[1]).toMatchObject({ kind: errors[0]!.kind, message: errors[0]!.message });
      }
      expect(table.info().backend).toBe(device);
      for (const t of [table, cpu]) t.release();
      w.free();
    });

    async function endsOnTheCpu(table: IpirSpTable, reason: string, call: { bytes: Uint8Array }, expected: Uint8Array) {
      const info = table.info();
      expect(info).toMatchObject({ backend: "cpu", deviceBytes: 0 });
      expect(info.backendReason).toContain(reason);
      const answered = await table.answer(call.bytes);
      expect(answered.backend).toBe("cpu");
      expect(Buffer.compare(answered.answers, expected)).toBe(0);
    }

    it("a refused buffer at a table's allocation, at a block's upload and during a call ends on the CPU with its bytes", async () => {
      const rows = 2048;
      const { cells, cpu, w, call, expected } = await reference(rows, RING, 11);
      const faults: [IpirSpFault, string][] = [
        ["open", `the ${device} backend did not take the table (out of memory`],
        ["set-block", "while block 0 was set"],
        ["call", "during a call"],
      ];
      for (const [fault, reason] of faults) {
        expect(ipir.testing.injectFault(fault)).toBe(true);
        const { table } = await ipir.build({ rows, capacity: 1, cells });
        if (fault !== "open") {
          expect(table.info().backend).toBe(device);
          const seen = warnings.length;
          const answered = await table.answer(call.bytes);
          expect(answered.backend).toBe("cpu");
          expect(Buffer.compare(answered.answers, expected)).toBe(0);
          expect(answered.warnings).toHaveLength(1);
          expect(answered.warnings[0]).toMatch(new RegExp(`^the ${device} backend failed to answer a call of 4 requests`));
          expect(answered.warnings[0]).toContain(reason);
          // onWarning hears the change of placement, once; the answer's own warning stays in its result.
          expect(answered.placement).toMatch(
            new RegExp(`^the ${device} backend failed: the CPU answers this table until the table's next step`),
          );
          expect(warnings.slice(seen)).toEqual([answered.placement]);
        }
        await endsOnTheCpu(table, reason, call, expected);
        table.release();
      }
      cpu.release();
      w.free();
    });

    it("a memory budget below a table's bytes places it on the CPU; one that holds it keeps it on the GPU", async () => {
      const rows = 2048;
      const { cells, cpu, w, call, expected } = await reference(rows, RING, 13);
      let report = await ipir.testing.probeAgain(withSwitches({ ...SETTING, memoryBudget: 32 * 2 ** 20 }));
      expect(report).toMatchObject({ picked: device, memoryBudget: 32 * 2 ** 20 });
      let { table } = await ipir.build({ rows, capacity: 1, cells });
      await endsOnTheCpu(table, "memory budget", call, expected);
      table.release();
      report = await ipir.testing.probeAgain(withSwitches({ ...SETTING, memoryBudget: 2 ** 30 }));
      ({ table } = await ipir.build({ rows, capacity: 1, cells }));
      expect(table.info().backend).toBe(device);
      expect(Buffer.compare(await table.respond(call.bytes), expected)).toBe(0);
      table.release();
      await ipir.testing.probeAgain(withSwitches(SETTING));
      cpu.release();
      w.free();
    });

    /** A table of `cells` on the GPU, answered once (so its build's blocks are on the GPU), and new cells for it. */
    async function onTheGpu(rows: number, salt: number) {
      const { cells, cpu, w, call, expected } = await reference(rows, 2 * RING, salt);
      const { table } = await ipir.build({ rows, capacity: 2, cells });
      expect((await table.answer(call.bytes)).backend).toBe(device);
      const fresh = await reference(rows, 2 * RING, salt + 1);
      const prepare = () =>
        Promise.all(
          [0, 1].map((block) =>
            table.prepareBlock(block, { cells: fresh.cells.subarray(block * rows * RING, (block + 1) * rows * RING) }),
          ),
        );
      const free = () => {
        for (const t of [table, cpu, fresh.cpu]) t.release();
        w.free();
        fresh.w.free();
      };
      return { cells, call, expected, table, fresh, prepare, free };
    }

    it("a step of several blocks returns without waiting for the GPU, and reaches it in one submission", async () => {
      const rows = 2048;
      const { table, fresh, prepare, free } = await onTheGpu(rows, 21);
      const before = ipir.testing.uploads(true)!;
      try {
        expect(before.held).toBe(true);
        const served = table.serve(await prepare());
        expect(served).toMatchObject({ served: [0, 1], warnings: [] });
        // Nothing reached the GPU yet (the preparations may have compiled the blocks there).
        const meanwhile = ipir.testing.uploads()!;
        expect({ ...meanwhile, compiled: before.compiled }).toEqual(before);
        // The call brings the step to the GPU itself, both blocks in one submission: copied from the host, or installed
        // from their copies on the GPU where the GPU compiled them.
        const answered = await table.answer(fresh.call.bytes);
        expect(answered).toMatchObject({ backend: device, warnings: [], generation: served.generation });
        expect(Buffer.compare(answered.answers, fresh.expected)).toBe(0);
        const after = ipir.testing.uploads()!;
        const onTheGpu = after.compiled - before.compiled;
        expect(onTheGpu).toBe(COMPILES_ON_THE_GPU.includes(device) ? 2 : 0);
        if (onTheGpu === 2) {
          expect([after.copies, after.blocks, after.installed, after.installSubmissions]).toEqual([
            before.copies,
            before.blocks,
            before.installed + 2,
            before.installSubmissions + 1,
          ]);
        } else {
          expect([after.copies, after.submissions, after.blocks, after.installed]).toEqual([
            before.copies + 1,
            before.submissions + 1,
            before.blocks + 2,
            before.installed,
          ]);
        }
      } finally {
        ipir.testing.uploads(false);
      }
      free();
    });

    it("an answer on the GPU says the generation of the blocks it was asked against, whichever answers it", async () => {
      const rows = 2048;
      const { cells, call, expected, table, fresh, prepare, free } = await onTheGpu(rows, 23);
      const generation = table.info().generation;
      ipir.testing.uploads(true);
      try {
        const prepared = await prepare();
        // Asked before the serve: the old blocks, whenever it runs; asked after: the new ones, on the GPU.
        const asked = table.answer(call.bytes);
        const served = table.serve(prepared);
        const [old, now] = await Promise.all([asked, table.answer(fresh.call.bytes)]);
        expect(old).toMatchObject({ generation, warnings: [] });
        expect(Buffer.compare(old.answers, expected)).toBe(0);
        call.decode(old.answers).forEach((row, i) => expect(row).toEqual(rowOf(cells, rows, rowsRead(rows)[i]!)));
        expect(now).toMatchObject({ backend: device, generation: served.generation, warnings: [] });
        expect(Buffer.compare(now.answers, fresh.expected)).toBe(0);
        expect(table.publishedMasks().generation).toBe(served.generation);
        fresh.call
          .decode(now.answers)
          .forEach((row, i) => expect(row).toEqual(rowOf(fresh.cells, rows, rowsRead(rows)[i]!)));
      } finally {
        ipir.testing.uploads(false);
      }
      free();
    });

    it("calls queued for the GPU when a step lands are answered there, and no thread for device calls answers on the CPU", async () => {
      const rows = 2048;
      const { call, expected, table, fresh, prepare, free } = await onTheGpu(rows, 27);
      const generation = table.info().generation;
      const prepared = await prepare();
      const cpuBefore = ipir.testing.uploads()!.cpuAnswersOnDeviceThreads;
      // Twelve calls queued: four held on the threads for device calls, eight waiting behind them.
      hooks().testHold({ answers: "hold" });
      const queued = Array.from({ length: 12 }, () => table.answer(call.bytes));
      await until(() => hooks().testHolds().answersWaiting === 4, "four calls held on the threads for device calls");
      const served = table.serve(prepared);
      const later = Array.from({ length: 6 }, () => table.answer(fresh.call.bytes));
      hooks().testHold({ answers: "run" });
      const [old, now] = await Promise.all([Promise.all(queued), Promise.all(later)]);
      for (const answered of old) {
        expect(answered).toMatchObject({ backend: device, generation, warnings: [] });
        expect(Buffer.compare(answered.answers, expected)).toBe(0);
      }
      for (const answered of now) {
        expect(answered).toMatchObject({ backend: device, generation: served.generation, warnings: [] });
        expect(Buffer.compare(answered.answers, fresh.expected)).toBe(0);
      }
      expect(ipir.testing.uploads()!.cpuAnswersOnDeviceThreads).toBe(cpuBefore);
      free();
    });

    it("a failure while a step is copied to the GPU moves the table to the CPU, and every answer says so", async () => {
      const rows = 2048;
      const { table, fresh, prepare, free } = await onTheGpu(rows, 25);
      expect(ipir.testing.injectFault("set-block")).toBe(true);
      const served = table.serve(await prepare());
      expect(served.warnings).toEqual([]);
      const seen = warnings.length;
      const first = await table.answer(fresh.call.bytes);
      expect(first.backend).toBe("cpu");
      expect(Buffer.compare(first.answers, fresh.expected)).toBe(0);
      expect(first.warnings).toHaveLength(1);
      expect(first.warnings[0]).toMatch(new RegExp(`^the ${device} backend failed to answer a call of 4 requests`));
      expect(first.warnings[0]).toContain("while block 0 was set");
      const info = table.info();
      expect(info).toMatchObject({ backend: "cpu", deviceBytes: 0 });
      expect(info.backendReason).toContain("while block 0 was set");
      for (let i = 0; i < 2; i++) {
        const answered = await table.answer(fresh.call.bytes);
        expect(answered.backend).toBe("cpu");
        expect(answered.warnings).toHaveLength(1);
        expect(answered.warnings[0]).toMatch(new RegExp(`^the ${device} backend failed to answer a call \\(.*the CPU answered the call$`));
        expect(answered.placement).toBeNull();
        expect(Buffer.compare(answered.answers, fresh.expected)).toBe(0);
      }
      // onWarning heard the change of placement once, not once per answer.
      expect(warnings.slice(seen)).toEqual([first.placement]);
      free();
    });

    it("a table whose GPU failed is placed on it again at its next step, and onWarning hears each change once", async () => {
      const rows = 2048;
      const { call, expected, table, fresh, prepare, free } = await onTheGpu(rows, 29);
      const seen = warnings.length;
      expect(ipir.testing.injectFault("call")).toBe(true);
      const failed = await table.answer(call.bytes);
      expect(failed).toMatchObject({ backend: "cpu", placement: expect.stringMatching(/\(try 1 of 3\)$/) });
      expect(Buffer.compare(failed.answers, expected)).toBe(0);
      const meanwhile = await table.answer(call.bytes);
      expect(meanwhile).toMatchObject({ backend: "cpu", placement: null });
      expect(meanwhile.warnings).toHaveLength(1);
      table.serve(await prepare());
      const again = await table.answer(fresh.call.bytes);
      expect(again).toMatchObject({
        backend: device,
        warnings: [],
        placement: `the ${device} backend answers this table again (try 1 of 3 since it failed)`,
      });
      expect(Buffer.compare(again.answers, fresh.expected)).toBe(0);
      expect(table.info()).toMatchObject({ backend: device, backendReason: null });
      expect(warnings.slice(seen)).toEqual([failed.placement, again.placement]);
      free();
    });

    it("with timing on, a call on the GPU reports the device's time", async () => {
      const report = await ipir.testing.probeAgain(withSwitches({ ...SETTING, timing: true }));
      const rows = 4096;
      const { cells, cpu, w } = await reference(rows, 2 * RING, 15);
      const { table } = await ipir.build({ rows, capacity: 2, cells });
      const call = w.call(Array.from({ length: 32 }, (_, i) => (i * 31 + 2) % rows));
      const answered = await table.answer(call.bytes);
      expect(answered.answers.length).toBe(32 * responseBytes(2 * RING));
      if (named(report, device)!.limits?.timestamps) expect(answered.deviceMs).toBeGreaterThan(0);
      else expect(answered.deviceMs).toBeNull();
      for (const t of [table, cpu]) t.release();
      w.free();
      await ipir.testing.probeAgain(withSwitches(SETTING));
    });
  });
});
