/**
 * The contract-state thread that `./read.ts` starts. It loads the ledger packages, which the main thread never does
 * (`../../ledger/load.ts`), and decodes each state from nodes the main thread already read, so it never waits on the
 * database.
 */

import { parentPort } from "node:worker_threads";
import { loadLedgerPackage } from "../../ledger/load.js";
import type { LedgerName, LedgerPackage } from "../../ledger/types.js";
import type { StateAnswer, StateRequest } from "./read.js";

const port = parentPort;
if (port === null) throw new Error("state-worker.ts runs only as a worker thread");

const packages = new Map<LedgerName, Promise<LedgerPackage>>();

function packageOf(ledger: LedgerName): Promise<LedgerPackage> {
  let loaded = packages.get(ledger);
  if (loaded === undefined) {
    // The network id is only used by emptyState, which this thread never calls.
    loaded = loadLedgerPackage(ledger, { networkId: "" });
    packages.set(ledger, loaded);
  }
  return loaded;
}

const hex = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("hex");

port.on("message", async (request: StateRequest) => {
  let answer: StateAnswer;
  try {
    const adapter = await packageOf(request.ledger);
    if (adapter.loadContractState === undefined) {
      throw new Error(`the ledger ${request.ledger} package cannot load a contract state`);
    }
    const byKey = new Map(request.nodes.map((node) => [hex(node.key), node]));
    const bytes = adapter.loadContractState(request.key, {
      get: (key) => {
        const node = byKey.get(hex(key));
        return node === undefined ? null : { data: node.data, children: node.children };
      },
    });
    try {
      // Drops the nodes from the package's caches so that the thread's memory does not grow with every state read.
      adapter.evict(request.nodes.map((node) => node.key));
    } catch {
      // A node another object still holds stays cached; nothing is wrong.
    }
    answer = { id: request.id, bytes };
  } catch (error) {
    answer = { id: request.id, error: error instanceof Error ? error.message : String(error) };
    // A trap leaves the WebAssembly instance unusable: end the thread so the reader starts a new one.
    if (error instanceof WebAssembly.RuntimeError) {
      port.postMessage(answer);
      process.exit(1);
    }
  }
  port.postMessage(answer);
});
