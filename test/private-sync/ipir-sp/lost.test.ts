import { describe, expect, it } from "vitest";
import type { IpirSpAddon } from "../../../src/private-sync/ipir-sp/index.js";
import {
  addonOrSkip,
  backendsOf,
  deviceOf,
  GPU_REQUIRED,
  rowOf,
  rowsRead,
  tableCells,
  wallet,
  warnings,
  withSwitches,
} from "./helpers.js";

/**
 * A GPU lost while the process runs, through the add-on, in a test file of its own (the device is the process's, and
 * stays lost): the table on it is answered by the CPU from its next call, with its bytes, and says once that a restart
 * brings the GPU back; a step does not place it on the GPU again; `backends()` reports the device lost and the CPU
 * picked; a table built later goes to the CPU. On the first device backend tested (`helpers.ts`: `metal` on a Mac,
 * `wgpu` elsewhere or when `UMBRADB_IPIR_SP_BACKENDS` names it), probed with it and the CPU as the setting. Skipped,
 * with the reason, where no device backend passed the probe, and a failure there instead with
 * `UMBRADB_IPIR_SP_GPU_REQUIRED=1`.
 */

const { addon, skip } = addonOrSkip();
const RING = 2048;
const first = addon === undefined ? undefined : await addon.backends();
const DEVICE = deviceOf(await backendsOf(addon));
const GPU = DEVICE !== undefined;

describe.skipIf(addon === undefined)(`a lost GPU${skip}`, () => {
  const ipir = addon as IpirSpAddon;

  it.runIf(GPU_REQUIRED)("a GPU passed the probe, as UMBRADB_IPIR_SP_GPU_REQUIRED asks", () => {
    expect(first?.picked).not.toBe("cpu");
    expect(DEVICE).toBeDefined();
  });

  it.skipIf(!GPU)(`sends its tables and later ones to the CPU, for the rest of the process (${DEVICE ?? "no device"})`, async () => {
    const device = DEVICE!;
    expect((await ipir.testing.probeAgain(withSwitches({ backends: [device, "cpu"] }))).picked).toBe(device);
    const rows = 2048;
    const cells = tableCells(rows, 2 * RING, 41);
    const { table } = await ipir.build({ rows, capacity: 2, cells });
    const w = await wallet({ rows, cols: 2 * RING, masks: table.publishedMasks().bytes });
    const call = w.call(rowsRead(rows));
    const before = await table.answer(call.bytes);
    expect(before.backend).toBe(device);
    const seen = warnings.length;
    expect(ipir.testing.injectFault("lose")).toBe(true);
    const lost = await table.answer(call.bytes);
    expect(lost.backend).toBe("cpu");
    expect(Buffer.compare(lost.answers, before.answers)).toBe(0);
    call.decode(lost.answers).forEach((row, i) => expect(row).toEqual(rowOf(cells, rows, rowsRead(rows)[i]!)));
    expect(lost.placement).toMatch(/until the process restarts: its device was lost/);
    // A step: the lost device does not get the table again.
    table.serve([await table.prepareBlock(0, {})]);
    const after = await table.answer(call.bytes);
    expect(after).toMatchObject({ backend: "cpu", placement: null });
    expect(table.info()).toMatchObject({ backend: "cpu", deviceBytes: 0 });
    const report = await ipir.backends();
    expect(report.picked).toBe("cpu");
    expect(report.backends.find((b) => b.name === device)).toMatchObject({ state: "lost" });
    expect(report.warnings.join("\n")).toContain("a restart of the process brings the device back");
    const { table: later } = await ipir.build({ rows, capacity: 1, cells: cells.subarray(0, rows * RING) });
    expect(later.info().backend).toBe("cpu");
    expect(later.info().backendReason).toContain("the device was lost");
    expect(warnings.slice(seen)).toEqual([lost.placement]);
    for (const t of [table, later]) t.release();
    w.free();
  });
});
