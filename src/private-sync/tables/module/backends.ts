/**
 * The IPIR+SP add-on's answer backends as a sync module meets them: its settings `answerBackends` and
 * `deviceMemoryBudget`, the add-on's `load` options they give, the one setting the modules of a process share, the
 * add-on's report logged once at the module's start (the backend picked, a backend that failed its probe), and each
 * warning the add-on gives while it runs (a table's GPU that failed, the CPU answering), each line with the module's
 * prefix. Both sync modules do this alike. Imports nothing of UmbraDB.
 */

import { z } from "zod";

import { ANSWER_BACKENDS } from "../../ipir-sp/index.js";
import type { TableEngine } from "../follow/index.js";

/** The known names in a list: `cuda, metal, wgpu, cpu`. */
const NAMES = ANSWER_BACKENDS.join(", ");

/** The known names as a sentence's list: `cuda, metal, wgpu and cpu`. */
const NAMES_LISTED = `${ANSWER_BACKENDS.slice(0, -1).join(", ")} and ${ANSWER_BACKENDS.at(-1)}`;

const NOT_NAMES = `the answer backends' setting is a list of names (${NAMES})`;
const NOT_BYTES = "a device memory budget is a whole number of bytes above 0";

/** The answer backends to try, in order: one or more of the add-on's names, each once. */
const answerBackends = z.array(z.string({ error: NOT_NAMES }), { error: NOT_NAMES }).check((ctx) => {
  const list = ctx.value;
  if (list.length === 0) {
    ctx.issues.push({ code: "custom", input: list, message: `the answer backends' setting lists at least one backend (${NAMES})` });
  }
  list.forEach((name, i) => {
    if (!(ANSWER_BACKENDS as readonly string[]).includes(name)) {
      ctx.issues.push({
        code: "custom",
        input: name,
        path: [i],
        message: `the answer backends' setting names no answer backend ${JSON.stringify(name)}: it may list ${NAMES_LISTED}`,
      });
    } else if (list.indexOf(name) < i) {
      ctx.issues.push({ code: "custom", input: name, path: [i], message: `the answer backends' setting lists ${name} twice` });
    }
  });
});

/** Bytes the add-on may hold on a GPU: a whole number above 0. */
const deviceMemoryBudget = z.int({ error: NOT_BYTES }).min(1, { error: NOT_BYTES });

/**
 * The answer-backend settings both sync modules take, operational (none changes what the database holds), both
 * optional; a module's settings schema spreads them in:
 * - `answerBackends`: the add-on's answer backends to try, in order (`load({ backends })`), each once: `cuda`, `metal`,
 *   `wgpu`, `cpu`; all four in that order without it. A list of one backend forces it, the process building no table
 *   where it fails its probe; one backend and then `cpu` uses it where it passes.
 * - `deviceMemoryBudget`: bytes the add-on may hold on a GPU for all its tables (`load({ memoryBudget })`); without it,
 *   only the device's limits and its refusals decide.
 *
 * The add-on has one setting a process: every sync module of a process gives the same values ({@link moduleEngine}).
 */
export const ANSWER_BACKEND_SETTINGS = {
  answerBackends: answerBackends.optional().meta({ kind: "operational" }),
  deviceMemoryBudget: deviceMemoryBudget.optional().meta({ kind: "operational" }),
};

/** A sync module's answer-backend settings, as its schema gives them. */
export interface AnswerBackendSettings {
  readonly answerBackends?: readonly string[] | undefined;
  readonly deviceMemoryBudget?: number | undefined;
}

/** The add-on's `load` options a module's answer-backend settings give: none for a setting left out. */
export interface AnswerBackendOptions {
  readonly backends?: readonly string[];
  readonly memoryBudget?: number;
}

/**
 * What a sync module makes its engine with: its warning handler and its answer-backend options, the add-on's `load`
 * options of the same names (so the add-on's `load` is an engine function as it is).
 */
export interface EngineOptions extends AnswerBackendOptions {
  readonly onWarning: (warning: string) => void;
}

/** A module's values, as the add-on compares them: no list is the default list. */
interface Values {
  readonly backends: readonly string[] | undefined;
  readonly budget: number | undefined;
}

const valuesOf = (settings: AnswerBackendSettings): Values => ({
  backends: settings.answerBackends,
  budget: settings.deviceMemoryBudget,
});

const listOf = (values: Values): string => (values.backends ?? ANSWER_BACKENDS).join(",");

const sameValues = (a: Values, b: Values): boolean => listOf(a) === listOf(b) && a.budget === b.budget;

const shown = (values: Values): string =>
  `answerBackends ${listOf(values)}${values.backends === undefined ? " (the default)" : ""} and deviceMemoryBudget ` +
  `${values.budget ?? "none"}`;

/**
 * The one answer-backend setting of the sync modules that load one engine. The add-on probes its backends once a
 * process, with the setting the first probe gives, and refuses another later (at a table's build, long after the
 * start): so the first module to make its engine keeps its values here, and a later module whose values differ is
 * refused at its start, naming both modules and both values. Values compare as the add-on compares them: no
 * `answerBackends` is the default list, written out or not; the order is part of the list.
 */
export class AnswerBackendSetting {
  #first: { readonly module: string; readonly values: Values } | undefined;

  /**
   * Makes `module`'s engine with `make`, given the add-on's options of its settings, once its values are those of the
   * module that started first (or it is the first); throws, making nothing, when they differ. A module whose `make`
   * throws leaves nothing kept.
   */
  claim<T>(module: string, settings: AnswerBackendSettings, make: (options: AnswerBackendOptions) => T): T {
    const values = valuesOf(settings);
    const first = this.#first;
    if (first !== undefined && !sameValues(first.values, values)) {
      throw new Error(
        `${module} is refused: its ${shown(values)} differ from ${first.module}'s, which started first in this process: ` +
          `${shown(first.values)}. The IPIR+SP add-on has one setting a process: give every sync module of the process ` +
          "the same answerBackends and deviceMemoryBudget",
      );
    }
    const made = make({
      ...(values.backends === undefined ? {} : { backends: [...values.backends] }),
      ...(values.budget === undefined ? {} : { memoryBudget: values.budget }),
    });
    this.#first ??= { module, values };
    return made;
  }
}

/**
 * The setting of each engine function: the modules given one function share one setting. The two sync modules of the
 * package are both given the layer's `load` itself, so a process's two modules over the add-on share one.
 */
const SETTINGS = new WeakMap<object, AnswerBackendSetting>();

/** The warning handler a module loads the add-on with: each warning written by `log` with the module's prefix. */
export function backendWarnings(module: string, log: (line: string) => void): (warning: string) => void {
  return (warning) => log(`${module}: ${warning}`);
}

/**
 * `module`'s engine: `engine` called with the module's warning handler ({@link backendWarnings}) and the add-on's
 * options of its answer-backend settings (none when it gives none: the add-on's default). Refused, with nothing made,
 * when another module given the same `engine` started first in this process with other values
 * ({@link AnswerBackendSetting}). Whatever `engine` throws (the add-on not built) is thrown as it is.
 */
export function moduleEngine(
  module: string,
  settings: AnswerBackendSettings,
  engine: (options: EngineOptions) => TableEngine,
  log: (line: string) => void,
): TableEngine {
  let setting = SETTINGS.get(engine);
  if (setting === undefined) {
    setting = new AnswerBackendSetting();
    SETTINGS.set(engine, setting);
  }
  return setting.claim(module, settings, (options) => engine({ onWarning: backendWarnings(module, log), ...options }));
}

/** What an engine reports of its answer backends, when it has the add-on's `backends()`. */
export interface BackendsReport {
  readonly log: readonly string[];
  readonly warnings: readonly string[];
}

/**
 * Logs the engine's report of its answer backends, once, if it has one. Its warnings reached the engine's warning
 * handler already, so only its other lines are logged here; a probe that fails is logged, and the first table build
 * meets it again.
 */
export async function logBackends(module: string, engine: TableEngine, log: (line: string) => void): Promise<void> {
  const backends = (engine as { backends?: () => Promise<BackendsReport> }).backends;
  if (typeof backends !== "function") return;
  try {
    const report = await backends.call(engine);
    for (const line of report.log) if (!report.warnings.includes(line)) log(`${module}: ${line}`);
  } catch (error) {
    log(`${module}: the probe of the IPIR+SP answer backends failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}
