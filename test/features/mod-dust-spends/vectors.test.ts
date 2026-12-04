import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { SpendsBuilder } from "../../../src/features/mod-dust-spends/builder.js";
import { fileEtag, type RewrittenTailFile } from "../../../src/private-sync/tables/files/index.js";
import { decodeSpendChunk, spendIndexStarts, spendPrefixOf } from "../../../src/private-sync/tables/index.js";
import { dustWorld, SpendFile, walkChain, WORLD_HEAD, worldCheck } from "./fixture-world.js";
import { filesAfter, GeneratedDust, standInRead } from "./stored-spends.js";

/**
 * The spend file's vectors, `test/private-sync/vectors/dust-spends/file.json` and `walk.json`
 * (`docs/private-sync/dust/spend-file.md`): the builder over the rows of a generated chain gives, at each height, the
 * file's entries, content hash and `etag`, mark, index and chunk ranges, and the date map's counter before the block; a test wallet's
 * walk over the fixture world's file gives each chain's steps, the false matches it drops and where each search
 * begins. `UMBRADB_WRITE_VECTORS=1` writes them again; otherwise the builder and the walk must give them exactly.
 */

const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";
const FILE_VECTOR = new URL("../../private-sync/vectors/dust-spends/file.json", import.meta.url);
const WALK_VECTOR = new URL("../../private-sync/vectors/dust-spends/walk.json", import.meta.url);
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const folders: string[] = [];
afterAll(() => {
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});

/** The chain of `file.json`: two full chunks and one still filling by its last height. */
const STREAM = "spend file vector";
const FIRST = 2;
const HEAD = 9;
/** The chain's genesis, which the builder is given and the etag hashes. */
const GENESIS = "00".repeat(32);
const SPENDS_AT: readonly (readonly [number, number])[] = [
  [2, 3],
  [4, 4093],
  [5, 0],
  [6, 2],
  [7, 4094],
  [8, 1],
  [9, 7],
];

async function fileVector(): Promise<Record<string, unknown>> {
  const chain = new GeneratedDust(STREAM, { first: FIRST, head: HEAD, spendsAt: new Map(SPENDS_AT), most: 3 });
  const dir = mkdtempSync(join(tmpdir(), "umbradb-dust-spends-vector-"));
  folders.push(dir);
  const builder = new SpendsBuilder();
  const read = standInRead(chain);
  const started = await builder.start({ module: "mod-dust", height: FIRST, first: FIRST, genesis: GENESIS, read, reads: { read: (body) => body(read) }, folder: dir, windowHeights: 4 });
  const spends = started.files.spends as RewrittenTailFile;
  const index = started.files["spends-chunks"]!;
  const heights: Record<string, unknown>[] = [];
  for (let h = FIRST; h <= HEAD; h++) {
    const before = await started.entriesBefore!("spends", h, read);
    if (h > FIRST) await builder.block({ height: h, read });
    const bytes = await spends.read(0, spends.size);
    const indexBytes = await index.read(0, index.size);
    const starts = spendIndexStarts(indexBytes);
    expect(hex(bytes), `the file at ${h}`).toBe(hex(filesAfter(chain, h).spends));
    heights.push({
      height: h,
      spendsBefore: before,
      entries: filesAfter(chain, h).entries,
      bytes: spends.size,
      contentHash: spends.contentHash,
      etag: fileEtag({ genesis: GENESIS, era: FIRST, module: "mod-dust", name: "spends" }, spends.contentHash),
      mark: spends.mark,
      index: hex(indexBytes),
      chunks: starts.map((start, k) => {
        const end = starts[k + 1] ?? spends.size;
        const chunk = decodeSpendChunk(bytes.subarray(start, end));
        return { range: [start, end - 1], first: chunk.first, count: chunk.count, firstHeight: chunk.firstHeight, sha256: sha256(bytes.subarray(start, end)) };
      }),
    });
  }
  await builder.close();
  return {
    about:
      "The Dust spend file and its index spends-chunks at each height of a generated chain whose era begins at block 2: two full chunks and one still filling by block 9. Per height: the spends before the block (the date map's first counter), the file's entries, size, content hash (the SHA-256 of its bytes), etag (docs/private-sync/common/public-files.md: of the genesis below, era eraFirstHeight, mod-dust and spends) and mark (where its full chunks end), the index's bytes, and each chunk's byte range (inclusive, as Range writes it), first entry, count, first height and SHA-256. The spends are the test generator's (test/features/mod-dust-spends/stored-spends.ts, GeneratedDust with this stream and these counts per block). Written by test/features/mod-dust-spends/vectors.test.ts.",
    stream: STREAM,
    genesis: GENESIS,
    eraFirstHeight: FIRST,
    spendsAt: Object.fromEntries(SPENDS_AT.map(([h, n]) => [String(h), n])),
    heights,
  };
}

function walkVector(): Record<string, unknown> {
  const world = dustWorld();
  const file = filesAfter(world, WORLD_HEAD);
  const view = new SpendFile(file.spends);
  const check = worldCheck(world);
  const rows = Array.from({ length: WORLD_HEAD + 1 }, (_, h) => world.rowsAt(h)).flat();
  return {
    about:
      "A test wallet's walk through the Dust fixture world's spend file at its last height (test/features/mod-dust-spends/fixture-world.ts; its key is a fixed test value given there, not here). Per chain: its first coin's position, and each search: the 4 bytes of the coin's nullifier and the first entry looked at (the first whose position is above the coin's, then the entry after a match); the entries that matched and were kept, with the coin each gave (its position); and the entries that matched and were dropped, their derived coin refused by the check (its commitment is not the one at its position). falseMatches: the entries of other owners sharing a wallet coin's 4 bytes.",
    file: hex(file.spends),
    entries: file.entries,
    prefixes: rows.map((row) => hex(spendPrefixOf(row.nullifier))),
    falseMatches: world.falseMatches,
    chains: world.chains.map((chain) => {
      const walked = walkChain(world, view, chain, check);
      return {
        name: chain.name,
        firstCoinPosition: Number(chain.coin.mtIndex),
        searches: walked.searches,
        kept: walked.steps.map((s) => ({ entry: s.entry, position: Number(s.coin.mtIndex) })),
        dropped: walked.dropped,
      };
    }),
  };
}

describe("the spend file's vectors", () => {
  it.each([
    ["file.json", FILE_VECTOR, fileVector],
    ["walk.json", WALK_VECTOR, async () => walkVector()],
  ] as const)("%s is what the builder and the walk give", async (_, url, make) => {
    const text = `${JSON.stringify(await make(), null, 1)}\n`;
    expect(text).not.toMatch(/"seed": "[0-9a-f]{64}"/);
    if (WRITE) writeFileSync(url, text);
    expect(text).toBe(readFileSync(url, "utf8"));
  });
});

describe("the spend file's client document", () => {
  const document = readFileSync(new URL("../../../docs/private-sync/dust/spend-file.md", import.meta.url), "utf8");

  it("works the vector's worked chunk byte by byte, every byte in order", () => {
    const chunks = JSON.parse(readFileSync(new URL("../../private-sync/vectors/dust-spends/chunks.json", import.meta.url), "utf8")) as { chunks: { name: string; bytes: string }[] };
    const worked = chunks.chunks.find((c) => c.name === "worked")!.bytes;
    const section = document.slice(document.indexOf("### A chunk worked byte by byte"), document.indexOf("## The file and its index"));
    const rows = section.split("\n").filter((line) => /^\| \d/.test(line));
    const written = rows.map((line) => line.split("|")[2]!.replace(/[` ]/g, "")).join("");
    expect(written).toBe(worked);
  });

  it("names every vector of its folder", () => {
    for (const name of ["chunks.json", "file.json", "walk.json"]) expect(document).toContain(`\`${name}\``);
  });
});
