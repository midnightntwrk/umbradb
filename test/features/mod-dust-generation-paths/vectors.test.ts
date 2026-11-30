import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

import { GENERATION_PATHS_NAME } from "../../../src/features/mod-dust-generation-paths/mod-dust-generation-paths.js";
import { GROUP_SIZE, merklePath, NODE_BYTES } from "../../../src/private-sync/merkle/index.js";
import { changesSince, firstCoinRecordParts, IPIR_SP_1, parseManifest, pathOf } from "../../../src/private-sync/tables/index.js";
import { elementOf, recordLeaf } from "../mod-dust-first-coins/ledger.js";
import { ledgerHash } from "../mod-dust-paths/dust-chain.js";
import { GENERATION_TREE } from "./generation-wallet.js";
import { generationVectors, vectorChain } from "./vectors.js";

/**
 * The generation path vectors (`test/private-sync/vectors/dust-generation-path/`, written by its `write-vectors.ts`):
 * made again from their chain, they are the committed files byte for byte; and from the files alone, a wallet's work
 * gives what they say: each first coin's leaf hashed from its first-coin record and owner key is its group's slot, its
 * path from the group record and the file's roots leads to the manifest's root (the ledger's own), a full group's
 * Night spent changes the file's entry and `etag` with no new entry, the open group's changes neither, and a returning
 * wallet's reads (`changesSince`) bring the file of the first height to the third's.
 */

const NAME = GENERATION_PATHS_NAME;
const folder = new URL("../../private-sync/vectors/dust-generation-path/", import.meta.url);
const committed = (name: string): string => readFileSync(new URL(name, folder), "utf8");
const bytes = (hex: string): Uint8Array => Uint8Array.from(Buffer.from(hex, "hex"));

interface VectorRead {
  readonly index: number;
  readonly group: number;
  readonly slot: number;
  readonly open: boolean;
  readonly leafBlock: number;
  readonly firstCoinRecord: string;
  readonly owner: string;
  readonly leaf: string;
  readonly record: string;
  readonly siblings: readonly string[];
  readonly goesLeft: readonly boolean[];
  readonly root: string;
}
interface VectorHeight {
  readonly height: number;
  readonly manifest: string;
  readonly fileGenerationPaths: string;
  readonly etag: string;
  readonly changed: readonly (readonly number[])[];
  readonly reads: readonly VectorRead[];
}

const groups = JSON.parse(committed("groups.json")) as { heights: VectorHeight[] };
const refresh = JSON.parse(committed("refresh.json")) as { copy: number; now: number; file: { bytes: [number, number][]; ifMatch: string }; masks: string[] };

describe("the generation path vectors", () => {
  let made: { groups: unknown; refresh: unknown };
  beforeAll(async () => {
    made = await generationVectors();
  }, 120_000);

  it("are the files their chain makes, byte for byte", () => {
    expect(committed("groups.json")).toBe(`${JSON.stringify(made.groups, null, 2)}\n`);
    expect(committed("refresh.json")).toBe(`${JSON.stringify(made.refresh, null, 2)}\n`);
  });

  it("give, from the files alone, each slot the wallet's leaf and each path the manifest's root", () => {
    const chain = vectorChain();
    for (const at of groups.heights) {
      const manifest = parseManifest("mod-dust", at.manifest, [IPIR_SP_1]);
      const entry = manifest.names[NAME]!;
      expect(entry.etag).toBe(at.etag);
      expect(entry.root, `the ledger's root at ${at.height}`).toBe(Buffer.from(chain.ledgerRoot(at.height)).toString("hex"));
      const roots = { size: manifest.names["first-coins"]!.entries!, closedRoots: bytes(at.fileGenerationPaths), openRoot: bytes(entry.openRoot!) };
      for (const r of at.reads) {
        const place = pathOf(manifest, NAME, r.index);
        expect([place.group, place.offset, place.open, place.leafBlock]).toEqual([r.group, r.slot, r.open, r.leafBlock]);
        const record = bytes(r.record);
        const leaf = recordLeaf(elementOf(bytes(r.owner)), firstCoinRecordParts(bytes(r.firstCoinRecord)));
        expect(Buffer.from(leaf).toString("hex"), `${r.index}'s leaf at ${at.height}`).toBe(r.leaf);
        expect(Buffer.from(record.subarray(r.slot * NODE_BYTES, (r.slot + 1) * NODE_BYTES)).toString("hex")).toBe(r.leaf);
        const path = merklePath(ledgerHash, roots, r.index, record, { expectedRoot: bytes(entry.root!), tree: GENERATION_TREE });
        expect([path.siblings.map((s) => Buffer.from(s).toString("hex")), path.goesLeft, Buffer.from(path.root).toString("hex")]).toEqual([r.siblings, r.goesLeft, r.root]);
      }
    }
    const [h4, h5, h6] = groups.heights;
    // Group 0's Night spent at 5: its entry and the etag change, no entry is added; the open group's at 6: neither.
    expect([h5!.fileGenerationPaths.length, h5!.fileGenerationPaths.slice(64)]).toEqual([h4!.fileGenerationPaths.length, h4!.fileGenerationPaths.slice(64)]);
    expect(h5!.fileGenerationPaths.slice(0, 64)).not.toBe(h4!.fileGenerationPaths.slice(0, 64));
    expect(h5!.etag).not.toBe(h4!.etag);
    expect([h6!.fileGenerationPaths, h6!.etag]).toEqual([h5!.fileGenerationPaths, h5!.etag]);
    expect(h5!.reads[0]!.leaf).not.toBe(h4!.reads[0]!.leaf);
    expect(h5!.changed[0]![h5!.reads[0]!.leafBlock]).toBe(5);
    expect(h6!.reads[2]!.open).toBe(true);
    expect(h6!.reads[2]!.leaf).not.toBe(h5!.reads[2]!.leaf);
    expect(Math.floor(600 / GROUP_SIZE)).toBe(h4!.fileGenerationPaths.length / 64);
  });

  it("bring a returning wallet's file from the first height to the third by the listed reads", () => {
    const copy = parseManifest("mod-dust", groups.heights[0]!.manifest, [IPIR_SP_1]);
    const now = parseManifest("mod-dust", groups.heights[2]!.manifest, [IPIR_SP_1]);
    const changes = changesSince(copy, now).names.find((n) => n.name === NAME)!;
    expect(JSON.parse(JSON.stringify(changes.file))).toEqual(refresh.file);
    expect(changes.masks.map((m) => m.route)).toEqual(refresh.masks);
    expect(refresh.file.ifMatch).toBe(groups.heights[2]!.etag);
    const held = bytes(groups.heights[0]!.fileGenerationPaths);
    const latest = bytes(groups.heights[2]!.fileGenerationPaths);
    for (const [start, end] of refresh.file.bytes) held.set(latest.subarray(start, end), start);
    expect(Buffer.from(held).toString("hex")).toBe(groups.heights[2]!.fileGenerationPaths);
  });
});
