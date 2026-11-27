import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";

import { MOD_SHIELDED_COMMITMENTS } from "../../../src/features/mod-shielded-commitments/mod-shielded-commitments.js";
import { COMMITMENT_ENTRY_BYTES, commitmentEntryParts } from "../../../src/private-sync/tables/index.js";
import { littleEndian, littleEndianBytes } from "../../ledger/evidence-checks.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { PROCESS_BACKENDS, type ProcessBackend } from "../../runner/process-backends.js";
import { standInShielded } from "../mod-shielded/harness.js";
import { FIXTURE_HEAD, fixtureChain } from "../mod-shielded/fixture-chain.js";
import { manifestAt, startChain, storedTablePart } from "./chain-harness.js";
import { padZero, scan } from "./scan.js";

/**
 * The vectors of `docs/private-sync/shielded/commitments-file.md` and `scan.md`, from one run of the fixture chain
 * (its outputs' nonces and points are drawn at each build, so the vectors keep the run that wrote them):
 * - `fixture-chain.json`: `file/commitments` after each block, its `entries` and `etag`, and the date map's first
 *   counter before each block;
 * - `scan.json`: each wallet's encryption secret as the scalar the scan takes (and the 32-byte stream its keys were made
 *   from), pad 0 of each entry under it, the positions that match, and a file of candidates: the wallet's own entry, an
 *   entry forged with another output's point and the 4 bytes the wallet's pad gives for it, and another's entry.
 *
 * `UMBRADB_WRITE_VECTORS=1` replays the chain through the process and writes them again; otherwise each is checked: the
 * files grow by whole entries, their `etag`s and counters follow from their bytes, and the reference scan of the
 * vector's file with the vector's secrets gives its pads and positions.
 */

const DIR = new URL("../../private-sync/vectors/commitments-file/", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");
const fromHex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "hex"));
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

interface FixtureVector {
  readonly about: string;
  readonly heights: readonly { readonly height: number; readonly entriesBefore: number; readonly entries: number; readonly etag: string; readonly file: string }[];
}

interface ScanVector {
  readonly about: string;
  readonly wallets: readonly {
    readonly name: string;
    readonly stream: string;
    readonly secret: string;
    readonly pads: readonly (string | null)[];
    readonly matches: readonly number[];
  }[];
  readonly element0: readonly (string | null)[];
  readonly candidates: { readonly wallet: string; readonly file: string; readonly matches: readonly number[]; readonly settled: readonly number[] };
}

const folder = tempFolder();
afterAll(() => folder.done());

/** Replays the fixture chain and gives both vectors. */
async function made(): Promise<{ fixture: FixtureVector; scanned: ScanVector }> {
  const chain = await fixtureChain();
  const backend = PROCESS_BACKENDS.find((b) => b.kind === "pglite") as ProcessBackend;
  await backend.start();
  try {
    const db = await backend.database();
    const run = await startChain(db, chain.scenario.records, [standInShielded(), MOD_SHIELDED_COMMITMENTS, storedTablePart()], {
      "mod-shielded": { folder: folder.path, chunks: { commitments: 2000 } },
    });
    try {
      await manifestAt(run, FIXTURE_HEAD);
      const served = (await run.get("/mod-shielded/file/commitments")).bytes;
      const rows = await db.query(
        `SELECT height::int AS height, commitment, ciphertext FROM core_ledger_state.events WHERE kind = 'zswap-output' ORDER BY height, tx_index, event_index`,
      );
      const entry = (row: Record<string, unknown>): Uint8Array => (row.ciphertext === null ? new Uint8Array(36) : Uint8Array.from(row.ciphertext as Uint8Array).slice(0, 36));
      const file = Buffer.concat(rows.map(entry));
      if (hex(served) !== hex(file)) throw new Error("the served file is not the stored rows' entries");
      const heights = [];
      for (let h = 0; h <= FIXTURE_HEAD; h++) {
        const entries = rows.filter((r) => Number(r.height) <= h).length;
        const entriesBefore = rows.filter((r) => Number(r.height) < h).length;
        const prefix = file.subarray(0, 36 * entries);
        heights.push({ height: h, entriesBefore, entries, etag: sha256(prefix), file: hex(prefix) });
      }
      const element0 = rows.map((r) => (r.ciphertext === null ? null : hex(Uint8Array.from(r.ciphertext as Uint8Array).subarray(32, 64))));
      const wallets = (["A", "B"] as const).map((name) => {
        const secret = chain.wallets[name].secret;
        const pads = rows.map((r) => {
          const parts = commitmentEntryParts(entry(r));
          const pad = parts === undefined ? undefined : padZero(parts.point, secret);
          return pad === undefined ? null : hex(littleEndianBytes(pad));
        });
        return { name, stream: hex(new Uint8Array(32).fill(name === "A" ? 0xa1 : 0xb2)), secret: hex(secret), pads, matches: scan(file, secret) };
      });
      const hexOf = (c: unknown): string => hex(c as Uint8Array);
      const mine = rows.findIndex((r) => chain.received.A.includes(hexOf(r.commitment)));
      const other = rows.findIndex((r) => chain.received.B.includes(hexOf(r.commitment)));
      const forged = entry(rows[other]!).slice();
      forged.set(littleEndianBytes(padZero(forged.subarray(0, 32), chain.wallets.A.secret)!).subarray(0, 4), 32);
      const candidates = Buffer.concat([entry(rows[mine]!), forged, entry(rows[other]!)]);
      return {
        fixture: {
          about:
            "file/commitments of the fixture chain (test/features/mod-shielded/fixture-chain.ts) after each block, from one run (its outputs' nonces and points are drawn at each build): the file's bytes, its entries and etag, and the date map's first counter before the block (the entries of the blocks before it). Position 5 or 6, the output the contract owns, has no ciphertext: its entry is zeros.",
          heights,
        },
        scanned: {
          about:
            "The scan of the last file of fixture-chain.json (docs/private-sync/shielded/scan.md). Per wallet: the 32-byte stream its keys were made from (ZswapSecretKeys.fromSeed), its encryption secret as the scalar the scan takes (32 bytes, little-endian), pad 0 = Poseidon(Poseidon(k*.u, k*.v), 0) of each entry's point, k* = point x secret (32 bytes, little-endian; null for an entry of zeros), and the positions whose 4 bytes equal its pad's first 4. element0 is each output's whole element 0 (null without a ciphertext): a wallet's own outputs have it equal to their pad 0. candidates: a file of A's entry, an entry forged with B's point and the 4 bytes A's pad 0 gives for it, and B's entry: A's scan matches the first two, and only the first settles (its whole element 0, or the output's record, says so).",
          wallets,
          element0,
          candidates: { wallet: "A", file: hex(candidates), matches: scan(candidates, chain.wallets.A.secret), settled: [0] },
        },
      };
    } finally {
      await run.close();
    }
  } finally {
    await backend.stop();
  }
}

describe("the commitments file's fixture and scan vectors", () => {
  it(WRITE ? "writes the vectors" : "the vectors hold together, and the reference scan of the vector's file gives its pads and positions", async () => {
    const fixturePath = new URL("fixture-chain.json", DIR);
    const scanPath = new URL("scan.json", DIR);
    if (WRITE || !existsSync(fixturePath)) {
      if (!WRITE) throw new Error("no vectors: run with UMBRADB_WRITE_VECTORS=1");
      const { fixture, scanned } = await made();
      mkdirSync(DIR, { recursive: true });
      writeFileSync(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
      writeFileSync(scanPath, `${JSON.stringify(scanned, null, 2)}\n`);
    }
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as FixtureVector;
    const scanned = JSON.parse(readFileSync(scanPath, "utf8")) as ScanVector;
    // The fixture: each height's file grows by whole entries; its counters and etag follow from its bytes.
    let before = "";
    for (const h of fixture.heights) {
      const bytes = fromHex(h.file);
      expect([bytes.length % COMMITMENT_ENTRY_BYTES, h.entries, h.etag, h.file.startsWith(before)], `height ${h.height}`).toEqual([
        0,
        bytes.length / COMMITMENT_ENTRY_BYTES,
        sha256(bytes),
        true,
      ]);
      expect(h.entriesBefore, `height ${h.height}`).toBe(before.length / (2 * COMMITMENT_ENTRY_BYTES));
      before = h.file;
    }
    const last = fromHex(fixture.heights.at(-1)!.file);
    expect(last.length).toBe(15 * COMMITMENT_ENTRY_BYTES);
    expect(scanned.element0.filter((e) => e === null).length).toBe(1);
    // The scan: the vector's pads and positions are the reference scan's; a match's pad is its whole element 0.
    for (const w of scanned.wallets) {
      const secret = fromHex(w.secret);
      expect(littleEndian(secret) > 0n).toBe(true);
      expect(scan(last, secret), `wallet ${w.name}`).toEqual(w.matches);
      for (let p = 0; p < last.length / COMMITMENT_ENTRY_BYTES; p++) {
        const parts = commitmentEntryParts(last.subarray(36 * p, 36 * p + 36));
        const pad = parts === undefined ? null : hex(littleEndianBytes(padZero(parts.point, secret)!));
        expect(pad, `wallet ${w.name}, position ${p}`).toBe(w.pads[p]);
        if (w.matches.includes(p)) expect(pad, `wallet ${w.name}, position ${p}`).toBe(scanned.element0[p]);
      }
    }
    expect(scanned.wallets.map((w) => w.matches.length)).toEqual([9, 5]);
    expect(scanned.wallets[0]!.matches.filter((p) => scanned.wallets[1]!.matches.includes(p))).toEqual([]);
    const candidates = fromHex(scanned.candidates.file);
    expect(scan(candidates, fromHex(scanned.wallets[0]!.secret))).toEqual([...scanned.candidates.matches]);
    expect(scanned.candidates.matches).toEqual([0, 1]);
  }, 600_000);
});
