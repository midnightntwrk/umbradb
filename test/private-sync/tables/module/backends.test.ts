import { describe, expect, it } from "vitest";
import { z } from "zod";

import { ANSWER_BACKENDS } from "../../../../src/private-sync/ipir-sp/index.js";
import type { TableEngine } from "../../../../src/private-sync/tables/follow/index.js";
import { IPIR_SP_1 } from "../../../../src/private-sync/tables/index.js";
import { ANSWER_BACKEND_SETTINGS, type EngineOptions, moduleEngine } from "../../../../src/private-sync/tables/module/index.js";
import { StandInEngine } from "../follow/stand-in-engine.js";

/**
 * The answer-backend settings both sync modules take, `answerBackends` and `deviceMemoryBudget`: what they accept and
 * refuse, and the add-on's `load` options they give a module's engine.
 */

const SETTINGS = z.object(ANSWER_BACKEND_SETTINGS);

/** Each issue of `value` as `path: message`. */
function issues(value: unknown): string[] {
  const result = SETTINGS.safeParse(value);
  return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

const NAMES = "the answer backends' setting is a list of names (cuda, metal, wgpu, cpu)";
const BUDGET = "a device memory budget is a whole number of bytes above 0";

describe("the answer-backend settings", () => {
  it("take a list of known names, each once, and a budget of whole bytes above 0; both may be left out", () => {
    for (const value of [
      {},
      { answerBackends: ["cpu"] },
      { answerBackends: ["metal", "wgpu", "cpu"] },
      { answerBackends: [...ANSWER_BACKENDS] },
      { deviceMemoryBudget: 1 },
      { answerBackends: ["cuda"], deviceMemoryBudget: 2 ** 33 },
    ]) {
      expect(issues(value), JSON.stringify(value)).toEqual([]);
    }
    expect(SETTINGS.parse({ answerBackends: ["wgpu", "cpu"], deviceMemoryBudget: 1024 })).toEqual({
      answerBackends: ["wgpu", "cpu"],
      deviceMemoryBudget: 1024,
    });
  });

  it("refuse an empty list, an unknown name, a name twice, anything but a list of names, and a budget that is not whole bytes above 0", () => {
    expect(issues({ answerBackends: [] })).toEqual([
      "answerBackends: the answer backends' setting lists at least one backend (cuda, metal, wgpu, cpu)",
    ]);
    expect(issues({ answerBackends: ["cpu", "abacus"] })).toEqual([
      'answerBackends.1: the answer backends\' setting names no answer backend "abacus": it may list cuda, metal, wgpu and cpu',
    ]);
    expect(issues({ answerBackends: ["wgpu", "cpu", "wgpu"] })).toEqual(["answerBackends.2: the answer backends' setting lists wgpu twice"]);
    expect(issues({ answerBackends: ["CPU"] })).toEqual([
      'answerBackends.0: the answer backends\' setting names no answer backend "CPU": it may list cuda, metal, wgpu and cpu',
    ]);
    expect(issues({ answerBackends: "cuda,cpu" })).toEqual([`answerBackends: ${NAMES}`]);
    expect(issues({ answerBackends: ["cpu", 1] })).toEqual([`answerBackends.1: ${NAMES}`]);
    for (const budget of [0, -1, 1.5, "1 GiB", 2 ** 53, null]) {
      expect(issues({ deviceMemoryBudget: budget }), String(budget)).toEqual([`deviceMemoryBudget: ${BUDGET}`]);
    }
  });
});

describe("a sync module's engine", () => {
  it("is made with the module's warning handler and the add-on's options of its settings; with none, no option", () => {
    const lines: string[] = [];
    const log = (line: string): void => {
      lines.push(line);
    };
    const given: EngineOptions[] = [];
    const engine = (options: EngineOptions): TableEngine => {
      given.push(options);
      return new StandInEngine({ profile: IPIR_SP_1 });
    };
    moduleEngine("mod-shielded", { answerBackends: ["metal", "cpu"], deviceMemoryBudget: 4096 }, engine, log);
    expect(given[0]).toMatchObject({ backends: ["metal", "cpu"], memoryBudget: 4096 });
    given[0]!.onWarning("the wgpu backend failed to answer a call");
    expect(lines).toEqual(["mod-shielded: the wgpu backend failed to answer a call"]);
    moduleEngine("mod-dust", {}, engine, log);
    expect(Object.keys(given[1]!)).toEqual(["onWarning"]);
    given[1]!.onWarning("a warning");
    expect(lines.at(-1)).toBe("mod-dust: a warning");
  });
});
