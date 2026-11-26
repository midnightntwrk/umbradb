// Writes `./reference.json`: the values an independent decoder gives for every ledger 9 Dust event of `./preprod.json`
// and `./mainnet.json`, which `test/ledger/dust-event-fields.test.ts` compares the adapter's with, field by field. The
// test does not run this script, and nothing in the repository imports what it imports.
//
// The decoder is the private shielded sync proof of concept's (`examples/private-shielded-sync/server/dust-index.ts`,
// `ledgerDustDecoder`, on the branch `poc-dust-sync` of midnightntwrk/umbradb, commit 4f362386), run with that
// checkout's own vendored ledger 9.1.0.1 package. Node.js 24 runs its TypeScript as it is:
//
//   node test/ledger/fixtures/dust-events/reference.mjs <a checkout of that branch>
//
// Per event, `poc` is what the decoder returns, and `package` what the decoder leaves out, read from the same package's
// event content: a first coin's initial value, nonce, creation time, seq and backing Night (its output's initial
// nonce), and an update's Night value, carried leaf and number of path entries.
// Integers are decimal text, bytes lowercase hexadecimal, times whole seconds since the Unix epoch.

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const checkout = process.argv[2];
if (checkout === undefined) throw new Error("usage: node reference.mjs <a checkout of the proof of concept>");
const { ledgerDustDecoder } = await import(`${checkout}/examples/private-shielded-sync/server/dust-index.ts`);
const ledger = await import(`${checkout}/vendor/ledger/v9/pkg/midnight_ledger_wasm_v9_fs.js`);
const decoder = ledgerDustDecoder(ledger);

const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const seconds = (date) => (date === undefined ? null : String(date.getTime() / 1000));
/** Bigints as decimal text, bytes as hexadecimal, everything else as it is. */
const plain = (value) =>
  JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? String(v) : v instanceof Uint8Array ? hex(v) : v)));

const values = [];
for (const network of ["preprod", "mainnet"]) {
  const fixture = JSON.parse(readFileSync(here(`./${network}.json`), "utf8"));
  for (const event of fixture.events.filter((e) => e.ledger !== "v8")) {
    const bytes = Uint8Array.from(Buffer.from(event.bytes, "hex"));
    const content = ledger.Event.deserialize(bytes).content;
    const at = { network, height: event.height, txIndex: event.txIndex, eventIndex: event.eventIndex, kind: event.kind };
    if (event.kind === "dust-spend-processed") {
      values.push({ ...at, poc: plain(decoder.spend(bytes)), package: {} });
    } else if (event.kind === "dust-initial-utxo") {
      const output = content.output;
      values.push({
        ...at,
        poc: plain(decoder.firstCoin(bytes)),
        package: {
          initialValue: String(output.initialValue),
          nonce: String(output.nonce),
          ctime: seconds(output.ctime),
          seq: output.seq,
          backingNight: output.backingNight,
        },
      });
    } else {
      const update = content.update;
      values.push({
        ...at,
        poc: plain(decoder.update(bytes)),
        package: { value: String(update.annotation.value), leafHash: update.leafHash, pathLength: update.path.length },
      });
    }
  }
}

const lines = values.map((value) => `  ${JSON.stringify(value)}`);
const about =
  "The proof of concept's decoding of every ledger 9 Dust event of ./preprod.json and ./mainnet.json, written by ./reference.mjs.";
writeFileSync(here("./reference.json"), `{\n "about": ${JSON.stringify(about)},\n "values": [\n${lines.join(",\n")}\n ]\n}\n`);
console.log(`${values.length} events`);
