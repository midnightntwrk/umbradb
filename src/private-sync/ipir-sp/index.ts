/**
 * The server's IPIR+SP layer over its N-API add-on (`native/ipir-sp/node/`, built by `npm run build:native`). Node
 * only. The add-on is optional: importing this file loads nothing; `load()` returns the add-on, or throws an
 * `IpirSpError` of kind `not-built` that names the command building it.
 *
 * - `load({ path?, onWarning?, maxAnswersInFlight?, buildThreads? })` → `IpirSpAddon`: `about`, `setup(rows)`,
 *   `sizes(rows, cols)`, `build({ rows, capacity, cells | blocks, backend?, pool? })` → `{ table, blockMasks,
 *   generation, buildMs, pool, warnings }`, `pools()`, `tableCount()`. Builds run on the build pool (a quarter of
 *   the cores, at a lower priority) unless `pool` is `main`, where answers and a block's compile run.
 * - `IpirSpTable`: `write(row, col, cells)`, `compileBlock(block)`, `prepareBlock(block, { cells?, runs? })` with
 *   `serve(prepared)` and `discard(prepared)` (blocks compiled aside, then served together), `respond(call)` (and
 *   `answer(call)`, with the generation, the backend and the warnings), `masks(block)` and `publishedMasks()` (with
 *   their generation), `info()`, `release()`.
 *
 * Every array a call is given is read during the call only: the add-on copies what it needs before the call returns
 * (`docs/private-sync/ipir-sp/server-addon.md`).
 *
 * The wallet's client, over its WebAssembly, is `./client/index.ts`.
 */

export {
  ADDON_ABI,
  ADDON_PATH,
  BUILD_COMMAND,
  DEFAULT_ANSWERS_IN_FLIGHT,
  IpirSpAddon,
  type IpirSpAbout,
  type IpirSpBuildInput,
  type IpirSpBuilt,
  type IpirSpPool,
  type IpirSpPoolName,
  type IpirSpPools,
  type IpirSpProfile,
  type IpirSpSetup,
  type IpirSpSizes,
  load,
  type LoadOptions,
  MAX_CELLS_AT_ONCE,
} from "./addon.js";
export { IpirSpError, type IpirSpErrorKind } from "./errors.js";
export {
  type IpirSpAnswers,
  type IpirSpBlockEdits,
  type IpirSpCompiled,
  type IpirSpMasks,
  type IpirSpPrepared,
  type IpirSpRun,
  type IpirSpServed,
  IpirSpTable,
  type IpirSpTableInfo,
} from "./table.js";
