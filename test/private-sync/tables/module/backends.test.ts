import { describe, expect, it } from "vitest";
import { z } from "zod";

import { ANSWER_BACKENDS } from "../../../../src/private-sync/ipir-sp/index.js";
import type { TableEngine } from "../../../../src/private-sync/tables/follow/index.js";
import { IPIR_SP_1 } from "../../../../src/private-sync/tables/index.js";
import {
  ANSWER_BACKEND_SETTINGS,
  AnswerBackendSetting,
  type EngineOptions,
  moduleEngine,
} from "../../../../src/private-sync/tables/module/index.js";
import { StandInEngine } from "../follow/stand-in-engine.js";

/**
 * The answer-backend settings both sync modules take, `answerBackends` and `deviceMemoryBudget`: what they accept and
 * refuse, the add-on's `load` options they give, and the one setting the modules that load one engine share: the first
 * module's values are kept, and a later module whose values differ is refused at its start, naming both.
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

describe("the one answer-backend setting of the modules that load one engine", () => {
  it("gives the add-on's load options of a module's settings; with none, none, so the add-on's default holds", () => {
    const given: unknown[] = [];
    const setting = new AnswerBackendSetting();
    setting.claim("mod-shielded", {}, (options) => given.push(options));
    setting.claim("mod-dust", { answerBackends: undefined, deviceMemoryBudget: undefined }, (options) => given.push(options));
    const forced = new AnswerBackendSetting();
    forced.claim("mod-shielded", { answerBackends: ["cpu"], deviceMemoryBudget: 1024 }, (options) => given.push(options));
    forced.claim("mod-dust", { answerBackends: ["cpu"], deviceMemoryBudget: 1024 }, (options) => given.push(options));
    expect(given).toEqual([{}, {}, { backends: ["cpu"], memoryBudget: 1024 }, { backends: ["cpu"], memoryBudget: 1024 }]);
    expect(Object.keys(given[0] as object)).toEqual([]);
  });

  it("starts a later module with the same values, the default list written out being the same as none", () => {
    const setting = new AnswerBackendSetting();
    setting.claim("mod-shielded", {}, () => undefined);
    expect(setting.claim("mod-dust", { answerBackends: ["cuda", "metal", "wgpu", "cpu"] }, () => "made")).toBe("made");
    // The same module started again in the process (a library host's restart) with the same values.
    expect(setting.claim("mod-shielded", {}, () => "again")).toBe("again");
  });

  it("refuses a later module whose values differ, naming both modules and both values, and makes no engine for it", () => {
    const setting = new AnswerBackendSetting();
    setting.claim("mod-shielded", {}, () => undefined);
    let made = false;
    expect(() => setting.claim("mod-dust", { answerBackends: ["wgpu", "cpu"] }, () => (made = true))).toThrow(
      "mod-dust is refused: its answerBackends wgpu,cpu and deviceMemoryBudget none differ from mod-shielded's, which " +
        "started first in this process: answerBackends cuda,metal,wgpu,cpu (the default) and deviceMemoryBudget none. " +
        "The IPIR+SP add-on has one setting a process: give every sync module of the process the same answerBackends " +
        "and deviceMemoryBudget",
    );
    expect(made).toBe(false);
    const budgeted = new AnswerBackendSetting();
    budgeted.claim("mod-dust", { answerBackends: ["cpu"], deviceMemoryBudget: 2048 }, () => undefined);
    expect(() => budgeted.claim("mod-shielded", { answerBackends: ["cpu"] }, () => undefined)).toThrow(
      "mod-shielded is refused: its answerBackends cpu and deviceMemoryBudget none differ from mod-dust's, which " +
        "started first in this process: answerBackends cpu and deviceMemoryBudget 2048.",
    );
    // The same names in another order are another setting: the order is the order the backends are tried in.
    expect(() => budgeted.claim("mod-shielded", { answerBackends: ["cpu"], deviceMemoryBudget: 2048 }, () => undefined)).not.toThrow();
    const ordered = new AnswerBackendSetting();
    ordered.claim("mod-shielded", { answerBackends: ["wgpu", "cpu"] }, () => undefined);
    expect(() => ordered.claim("mod-dust", { answerBackends: ["cpu", "wgpu"] }, () => undefined)).toThrow(/^mod-dust is refused/);
  });

  it("keeps nothing of a module whose engine failed to be made: the next module's values are the first", () => {
    const setting = new AnswerBackendSetting();
    expect(() =>
      setting.claim("mod-shielded", { answerBackends: ["cpu"] }, () => {
        throw new Error("the IPIR+SP add-on is not built");
      }),
    ).toThrow("not built");
    expect(setting.claim("mod-dust", { answerBackends: ["wgpu", "cpu"] }, () => "made")).toBe("made");
    expect(() => setting.claim("mod-shielded", { answerBackends: ["cpu"] }, () => undefined)).toThrow(/differ from mod-dust's/);
  });
});

describe("a sync module's engine", () => {
  it("is made with the module's warning handler and settings; the modules given one engine share one setting, another engine has its own", () => {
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
    moduleEngine("mod-dust", { answerBackends: ["metal", "cpu"], deviceMemoryBudget: 4096 }, engine, log);
    given[1]!.onWarning("a warning");
    expect(lines.at(-1)).toBe("mod-dust: a warning");
    expect(() => moduleEngine("mod-dust", {}, engine, log)).toThrow(/^mod-dust is refused: its answerBackends cuda,metal,wgpu,cpu \(the default\)/);
    expect(given).toHaveLength(2);
    // Another engine function: a setting of its own.
    moduleEngine("mod-dust", {}, (options) => engine(options), log);
    expect(Object.keys(given[2]!)).toEqual(["onWarning"]);
  });
});
