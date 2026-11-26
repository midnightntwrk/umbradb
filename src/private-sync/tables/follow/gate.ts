/**
 * One gate per process, shared by both sync modules, in front of the answers the CPU makes: a chain block's compiles
 * run on the same pool as the answers, so the gate keeps the calls inside the add-on few, and lets no new call in
 * while a chain block's blocks compile.
 *
 * - At most `limit` calls are inside at once. A call that finds the gate full, or a block's blocks compiling, waits;
 *   the waiting calls go in, in the order they came, as calls end and when the block's compiles end.
 * - Calls already inside when a block's compiles start finish: the gate stops only new ones.
 * - When a module publishes its next height, its calls still waiting read the height before: they go in first, in
 *   order, while fewer than `limit` calls are inside (another module's compiles do not hold them), and are answered
 *   with the tables of that height; the others are refused at once, never run (`published`). The limit holds.
 * - Tables a device answers do not go through the gate (the follower calls them directly).
 * - No bound on the calls waiting and no cap per client: the core's own limits bound them (each waiting call holds
 *   one of the core's read sessions, which bound how many there are).
 */

/** A call waiting at the gate. */
interface Waiter {
  readonly owner: object;
  readonly start: () => void;
  readonly refuse: (error: unknown) => void;
}

/** What the gate holds now. */
export interface GateState {
  readonly limit: number;
  readonly inside: number;
  readonly waiting: number;
  /** Chain blocks whose blocks are compiling. */
  readonly blocks: number;
}

/** The calls inside the add-on at once when no limit is given, for tables the CPU answers. */
export const DEFAULT_CALLS_AT_ONCE = 2;

export class AnswerGate {
  readonly limit: number;
  #inside = 0;
  #blocks = 0;
  readonly #waiting: Waiter[] = [];

  constructor(options: { readonly limit?: number } = {}) {
    const limit = options.limit ?? DEFAULT_CALLS_AT_ONCE;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError(`the calls at once are a whole number of 1 or more, got ${limit}`);
    this.limit = limit;
  }

  /** What the gate holds now. */
  state(): GateState {
    return { limit: this.limit, inside: this.#inside, waiting: this.#waiting.length, blocks: this.#blocks };
  }

  /**
   * Runs `call` once the gate lets it in: at once (on this tick) when there is room and no block's blocks compile,
   * otherwise when its turn comes. `owner` is the module it is for. The promise settles with `call`'s, or is refused
   * at its module's publication (`published`).
   */
  run<T>(owner: object, call: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const start = (): void => {
        this.#inside++;
        let running: Promise<T>;
        try {
          running = call();
        } catch (error) {
          running = Promise.reject(error);
        }
        running.then(resolve, reject).finally(() => {
          this.#inside--;
          this.#pump();
        });
      };
      if (this.#blocks === 0 && this.#inside < this.limit && this.#waiting.length === 0) start();
      else this.#waiting.push({ owner, start, refuse: reject });
    });
  }

  /** A chain block's compiles start: no new call goes in until they end. */
  blockStarted(): void {
    this.#blocks++;
  }

  /** A chain block's compiles ended: waiting calls go in, in order, up to the limit. */
  blockEnded(): void {
    if (this.#blocks === 0) throw new Error("a block ended that had not started");
    this.#blocks--;
    this.#pump();
  }

  /**
   * `owner` publishes its next height: its calls still waiting go in, in order, while fewer than `limit` calls are
   * inside (whatever block compiles); each of the others is refused at once with `gone()`, never run.
   */
  published(owner: object, gone: () => unknown): void {
    const mine = this.#waiting.filter((w) => w.owner === owner);
    if (mine.length === 0) return;
    const others = this.#waiting.filter((w) => w.owner !== owner);
    this.#waiting.length = 0;
    this.#waiting.push(...others);
    for (const w of mine) {
      if (this.#inside < this.limit) w.start();
      else w.refuse(gone());
    }
  }

  #pump(): void {
    while (this.#blocks === 0 && this.#inside < this.limit && this.#waiting.length > 0) this.#waiting.shift()!.start();
  }
}
