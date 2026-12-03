/**
 * `npx tsx tools/confidential-token-register/main.ts derive|register …`: see `./command.ts`, which this only connects
 * to the process.
 */

import { runRegisterCommand } from "./command.js";

process.exitCode = await runRegisterCommand(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
});
