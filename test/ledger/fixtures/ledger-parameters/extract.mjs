// Writes `./chains.json`: the ledger parameters after real blocks of Mainnet, Preprod and Preview, for
// `test/ledger/ledger-parameter-values.test.ts`. The test does not run this script.
//
// UmbraDB stores no parameters column: they are part of each stored ledger state, and a database keeps the nodes of its
// last few states only. So the parameters come from the states each database still holds, its last two heights, read
// with the package of the height's ledger through a node store over `core_ledger_state.nodes` (the state's root node
// holds them). Preprod's two `param-change` events, both at block 0, are added as stored. The databases are synced
// UmbraDB databases (public chain data), read only, every query bounded by a height or a key:
//
//   node test/ledger/fixtures/ledger-parameters/extract.mjs <container> <database>[=<network>]...
//
// for example `extract.mjs lss-bench-pg tm_mainnet=mainnet tm_full=preprod tm_preview=preview
// lss_full_at_557034=preprod lss_full_at_2496691=preprod lss_full_at_3346849=preprod lss_full_at_3396542=preprod`.

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const [container, ...databases] = process.argv.slice(2);
if (container === undefined || databases.length === 0) throw new Error("usage: node extract.mjs <container> <database>[=<network>]...");
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const PACKAGES = {
  v8: "vendor/ledger/v8/pkg/midnight_ledger_wasm_fs.js",
  "v9-rc3": "vendor/ledger/v9-rc3/pkg/midnight_ledger_wasm_v9_fs.js",
  "v9-rc5": "vendor/ledger/v9-rc5/pkg/midnight_ledger_wasm_v9_fs.js",
  v9: "vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js",
};
const packages = {};
for (const [ledger, path] of Object.entries(PACKAGES)) packages[ledger] = await import(`${root}${path}`);

const QUERIES = {
  below: "SELECT max(height) - 1 FROM core_ledger_state.states",
  genesis: "SELECT encode(hash, 'hex') FROM core_block_commit.blocks WHERE height = 0",
  state:
    "SELECT encode(s.state_key, 'hex'), b.ledger_version FROM core_ledger_state.states s JOIN core_block_commit.blocks b ON b.height = s.height WHERE s.height = $height",
  node: "SELECT encode(data, 'hex'), encode(children, 'hex') FROM core_ledger_state.nodes WHERE node_key = '\\x$key'",
  paramChanges:
    "SELECT tx_index, event_index, encode(bytes, 'hex') FROM core_ledger_state.events WHERE height = 0 AND kind = 'param-change' ORDER BY tx_index, event_index",
};

/** One statement inside `BEGIN READ ONLY`, its rows as lists of text. */
function rows(database, sql) {
  const out = execFileSync("docker", ["exec", container, "psql", "-U", "postgres", "-d", database, "-At", "-F", "|", "-c", `BEGIN READ ONLY; ${sql}; COMMIT;`], {
    encoding: "utf8",
  });
  return out.split("\n").filter((line) => line !== "" && line !== "BEGIN" && line !== "COMMIT").map((line) => line.split("|"));
}
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const bytesOf = (text) => Uint8Array.from(Buffer.from(text, "hex"));

const parameters = [];
const paramChanges = [];
for (const named of databases) {
  const [database, network = database] = named.split("=");
  const [[genesis]] = rows(database, QUERIES.genesis);
  const [[below]] = rows(database, QUERIES.below);
  for (const height of [BigInt(below), BigInt(below) + 1n]) {
    const [[keyText, ledger]] = rows(database, QUERIES.state.replace("$height", String(height)));
    const store = {
      get(key) {
        const found = rows(database, QUERIES.node.replace("$key", hex(key)));
        return found.length === 0 ? null : { data: bytesOf(found[0][0]), children: bytesOf(found[0][1]) };
      },
    };
    const state = packages[ledger].loadState(bytesOf(keyText), store);
    const params = state.parameters;
    parameters.push({ network, database, genesis, height: String(height), ledger, stateKey: keyText, parameters: hex(params.serialize()) });
    params.free();
    state.free();
  }
  if (network === "preprod" && paramChanges.length === 0) {
    for (const [tx, event, bytes] of rows(database, QUERIES.paramChanges)) {
      paramChanges.push({ network, database, height: "0", txIndex: Number(tx), eventIndex: Number(event), ledger: "v8", bytes });
    }
  }
}

writeFileSync(
  fileURLToPath(new URL("./chains.json", import.meta.url)),
  `${JSON.stringify(
    {
      about:
        "The ledger parameters after real blocks, read from synced UmbraDB databases' retained ledger states, and Preprod's param-change events of block 0 as core_ledger_state.events stores them; written by ./extract.mjs (its header and `queries` say how).",
      queries: QUERIES,
      parameters,
      paramChanges,
    },
    null,
    1,
  )}\n`,
);
console.log(`${parameters.length} parameter sets, ${paramChanges.length} param-change events`);
