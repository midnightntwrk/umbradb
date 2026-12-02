import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { changesSince, type Manifest, type MaskPart, masksToDownload, nullifierReadMasks, tablesFor } from "../../../src/private-sync/tables/index.js";
import { labelEtagOf } from "../file-etag.js";
import { dustMainnet, type Patch, patched, shielded50Million, shieldedMainnet } from "./manifests.js";

const h = (label: string): string => createHash("sha256").update(label).digest("hex");
/** The `etag` a manifest like `m` names for an example file `name` whose bytes are `label`'s: of `m`'s genesis and era. */
const tag = (m: Pick<Manifest, "module" | "genesis" | "eraFirstHeight">, name: string, label: string): string => labelEtagOf(m.module, m, name, label);

/** `manifest` at `height`, its window and block hash following, with `names` patched. */
function at(manifest: Manifest, height: number, names: Patch["names"] = {}, top: Patch["top"] = {}): Manifest {
  return patched(manifest, { top: { height, oldestHeight: Math.max(0, height - 19), blockHash: h(`block ${height}`), ...top }, names });
}

/** Mask parts as `name/table/block`, at `height`. */
function masks(height: number, ...parts: string[]): MaskPart[] {
  return parts.map((p) => {
    const [name, table, block] = p.split("/") as [string, string, string];
    return { name, table: Number(table), block: Number(block), route: `${height}/masks/${p}` };
  });
}

const entries = (fileBytes: number, ...ranges: [number, number][]) => ({
  kind: "entries",
  entries: ranges,
  bytes: ranges.map(([a, b]) => [a * fileBytes, b * fileBytes]),
});

const H = 3605000;

describe("what changed since the wallet's copy", () => {
  it("nothing: the same manifest, or a later height where nothing grew", () => {
    const s = shieldedMainnet();
    expect(changesSince(s, s)).toEqual({ dropped: [], names: [] });
    expect(changesSince(s, at(s, H + 3))).toEqual({ dropped: [], names: [] });
    const d = dustMainnet();
    expect(changesSince(d, at(d, H + 1))).toEqual({ dropped: [], names: [] });
  });

  it("appended entries within a block: the new entries, the one block, and the open group's half", () => {
    const s = shieldedMainnet();
    const now = at(s, H + 1, {
      commitments: { entries: 38060, etag: tag(s, "commitments", "c1") },
      nullifiers: { entries: 38060, etag: tag(s, "nullifiers", "n1") },
    });
    expect(changesSince(s, now)).toEqual({
      dropped: [],
      names: [
        { name: "commitments", why: "updated", file: { ...entries(36, [38053, 38060]), ifMatch: tag(s, "commitments", "c1") }, masks: masks(H + 1, "commitments/0/0") },
        // The nullifier file's new entries, 7 bytes each; no masks of the nullifier table at a sync.
        { name: "nullifiers", why: "updated", file: { ...entries(7, [38053, 38060]), ifMatch: tag(s, "nullifiers", "n1") }, masks: [] },
        // No new full group (148 still), but group 148, open in the copy, gained leaves 165 to 171: its second half.
        { name: "paths", why: "updated", masks: masks(H + 1, "paths/0/1") },
      ],
    });
  });

  it("across a block boundary: both blocks, and a new full group in the roots file", () => {
    const copy = at(shieldedMainnet(), H, { commitments: { entries: 83960 } });
    const now = at(copy, H + 1, { commitments: { entries: 83980, cols: 4096 } });
    const c = changesSince(copy, now);
    expect(c.names.map((n) => n.name)).toEqual(["commitments", "paths"]);
    expect(c.names[0]).toEqual({
      name: "commitments",
      why: "updated",
      file: { ...entries(36, [83960, 83980]), ifMatch: now.names.commitments!.etag },
      masks: masks(H + 1, "commitments/0/0", "commitments/0/1"),
    });
    // Leaves 83,960 to 83,979 are in groups 327 (full now: root 327 joins the file), its second half, and 328 (open),
    // its first half: both blocks of unit 0, one from each group.
    expect(c.names[1]).toEqual({
      name: "paths",
      why: "updated",
      file: { ...entries(32, [327, 328]), ifMatch: now.names.paths!.etag },
      masks: masks(H + 1, "paths/0/0", "paths/0/1"),
    });
  });

  it("a new column block after a full one: only the new block", () => {
    const copy = at(shieldedMainnet(), H, { commitments: { entries: 83968 } });
    const now = at(copy, H + 1, { commitments: { entries: 83975, cols: 4096 } });
    const c = changesSince(copy, now);
    expect(c.names[0]).toMatchObject({ name: "commitments", file: entries(36, [83968, 83975]), masks: masks(H + 1, "commitments/0/1") });
    // 83,968 leaves are 328 full groups: the new leaves open group 328, in unit 0, its first half; no new full group.
    expect(c.names[1]).toEqual({ name: "paths", why: "updated", masks: masks(H + 1, "paths/0/0") });
  });

  it("a group table whose old unit was full: the new unit whole, both halves, though only its first gained leaves", () => {
    // 2,048 groups fill unit 0 of a 2,048-row table: 524,288 leaves, every group full. Unit 1 held no record in the
    // copy: a fresh wallet downloads both its blocks, so the returning wallet reads both too.
    const copy = at(shieldedMainnet(), H, { commitments: { entries: 524_288, cols: 14336 }, paths: { cols: 4096 } });
    const now = at(copy, H + 1, { commitments: { entries: 524_300 }, paths: { cols: 8192 } });
    expect(changesSince(copy, now).names.find((n) => n.name === "paths")).toEqual({
      name: "paths",
      why: "updated",
      masks: masks(H + 1, "paths/0/2", "paths/0/3"),
    });
  });

  describe("a block new to the wallet is read whole; one it held is read again when written", () => {
    const pathsMasks = (copy: Manifest, now: Manifest) => changesSince(copy, now).names.find((n) => n.name === "paths")?.masks;

    it("a tree that was empty: the first unit, both halves, from 0 to 100 leaves", () => {
      const copy = at(shieldedMainnet(), H, { commitments: { entries: 0 } });
      const now = at(copy, H + 1, { commitments: { entries: 100 } });
      expect(pathsMasks(copy, now)).toEqual(masks(H + 1, "paths/0/0", "paths/0/1"));
    });

    it("two tables: table 1's first unit, served as zeros since table 0's, is read again only in the half group 1 wrote", () => {
      // 256 leaves are group 0 (table 0); 300 open group 1, table 1's first record, at offsets 0 to 43. The copy's
      // wallet already holds both blocks of table 1's unit 0: every table serves the fullest table's blocks.
      const two = { paths: { tables: 2 } };
      const copy = at(shieldedMainnet(), H, { commitments: { entries: 256 }, ...two });
      const now = at(copy, H + 1, { commitments: { entries: 300 }, ...two });
      expect(masksToDownload(copy, ["paths"]).map((p) => `${p.table}/${p.block}`)).toEqual(["0/0", "0/1", "1/0", "1/1"]);
      expect(pathsMasks(copy, now)).toEqual(masks(H + 1, "paths/1/0"));
    });

    it("a block more served: every table's new block, though only table 0 has a record there", () => {
      // 2 tables of 2,048 rows, 41 records a row: 83,968 records a block a table. 167,937 records put one in table
      // 0's block 1; both tables serve two blocks from then on.
      const two = { commitments: { tables: 2, rows: 2048 } };
      const copy = at(shieldedMainnet(), H, { commitments: { ...two.commitments, entries: 167_936, cols: 2048 } });
      const now = at(copy, H + 1, { commitments: { ...two.commitments, entries: 167_937, cols: 4096 } });
      expect(changesSince(copy, now).names[0]!.masks).toEqual(masks(H + 1, "commitments/0/1", "commitments/1/1"));
    });

    it("a record table: a new unit is the block of its new records, as before", () => {
      const copy = at(shieldedMainnet(), H, { commitments: { entries: 83_968 } });
      const now = at(copy, H + 1, { commitments: { entries: 83_969, cols: 4096 } });
      expect(changesSince(copy, now).names[0]!.masks).toEqual(masks(H + 1, "commitments/0/1"));
    });

    it("a table carrying changed: a new unit's blocks whatever changed says of them", () => {
      // 524,288 first coins fill unit 0 of generation-paths (2,048 groups); 524,300 open unit 1, whose second half no
      // leaf has written yet. A server that wrote 0 there still has its block read: a fresh wallet downloads it.
      const fc = tablesFor(dustMainnet().profile, 64, 524_300);
      const fcChanged = (height: number) => Array.from({ length: fc.tables }, () => Array<number>(fc.cols / 2048).fill(height));
      const copy = at(dustMainnet(), H, {
        "first-coins": { entries: 524_288, ...fc, changed: fcChanged(H - 1) },
        "generation-paths": { cols: 4096, changed: [[H - 1, H - 1]] },
      });
      const now = at(copy, H + 1, {
        "first-coins": { entries: 524_300, changed: fcChanged(H + 1) },
        "generation-paths": { cols: 8192, changed: [[H - 1, H - 1, H + 1, 0]] },
      });
      expect(changesSince(copy, now).names.find((n) => n.name === "generation-paths")!.masks).toEqual(
        masks(H + 1, "generation-paths/0/2", "generation-paths/0/3"),
      );
    });
  });

  describe("a group table read again by the half that gained leaves", () => {
    const pathsMasks = (copy: Manifest, now: Manifest): readonly MaskPart[] | undefined => changesSince(copy, now).names.find((n) => n.name === "paths")?.masks;
    /** The shielded Mainnet manifest with `entries` commitments, at `height`. */
    const tree = (height: number, entries: number, more: Patch["names"] = {}) => at(shieldedMainnet(), height, { commitments: { entries }, ...more });

    it("leaves within one half: that half's block only", () => {
      // Group 148 starts at leaf 37,888: offsets 0 to 11 are its first half, 165 to 171 its second.
      expect(pathsMasks(tree(H, 37_888), tree(H + 1, 37_900))).toEqual(masks(H + 1, "paths/0/0"));
      expect(pathsMasks(tree(H, 38_053), tree(H + 1, 38_060))).toEqual(masks(H + 1, "paths/0/1"));
    });

    it("the open group of the copy, from its first half into its second: both blocks", () => {
      expect(pathsMasks(tree(H, 38_000), tree(H + 1, 38_053))).toEqual(masks(H + 1, "paths/0/0", "paths/0/1"));
    });

    it("across groups in one table: the halves of each group, joined per block", () => {
      // Group 147's second half (offsets 168 to 255) and group 148's first (0 to 11): blocks 1 and 0 of unit 0.
      expect(pathsMasks(tree(H, 37_800), tree(H + 1, 37_900))).toEqual(masks(H + 1, "paths/0/0", "paths/0/1"));
      // A group between the first and the last is whole: every half, whatever the ends.
      expect(pathsMasks(tree(H, 37_600), tree(H + 1, 37_900))).toEqual(masks(H + 1, "paths/0/0", "paths/0/1"));
    });

    it("across units: the second half of the last group of unit 0, and unit 1 whole, new to the wallet", () => {
      // Group 2,047 (unit 0) gains offsets 168 to 255; group 2,048 opens unit 1 with offsets 0 to 11. Unit 1 held no
      // record in the copy, so both its blocks are read, not only the half its leaves are in.
      const copy = tree(H, 524_200, { commitments: { entries: 524_200, cols: 14_336 }, paths: { cols: 4096 } });
      const now = tree(H + 1, 524_300, { commitments: { entries: 524_300, cols: 14_336 }, paths: { cols: 8192 } });
      expect(pathsMasks(copy, now)).toEqual(masks(H + 1, "paths/0/1", "paths/0/2", "paths/0/3"));
    });

    it("several tables: each group's half in its own table", () => {
      // Two tables: group 147 is table 1's, group 148 table 0's; both at index 73 or 74 of unit 0.
      const two = { paths: { tables: 2 } };
      expect(pathsMasks(tree(H, 37_800, two), tree(H + 1, 37_900, two))).toEqual(masks(H + 1, "paths/0/0", "paths/1/1"));
      // 50 million: group 195,312 (table 0, unit 3) gains its second half and becomes full (root 195,312 joins the
      // file); group 195,313 (table 1, unit 3) opens with its first half.
      const fifty = shielded50Million();
      const now = at(fifty, fifty.height + 1, { commitments: { entries: 50_000_200 } });
      expect(changesSince(fifty, now).names.find((n) => n.name === "paths")).toEqual({
        name: "paths",
        why: "updated",
        file: { ...entries(32, [195_312, 195_313]), ifMatch: now.names.paths!.etag },
        masks: masks(fifty.height + 1, "paths/0/7", "paths/1/6"),
      });
    });

    it("the Dust commitment tree, its size in paths.leaves", () => {
      // 933,567 leaves: group 3,646 at offset 191, its second half; 933,700 reaches offset 68 of group 3,647.
      const d = dustMainnet();
      const now = at(d, H + 1, { paths: { leaves: 933_700 } });
      expect(changesSince(d, now).names.find((n) => n.name === "paths")).toMatchObject({ masks: masks(H + 1, "paths/0/0", "paths/0/1") });
    });
  });

  it("changed newer on one block: that block's masks only", () => {
    const fc = tablesFor(dustMainnet().profile, 64, 150_000);
    expect(fc).toEqual({ tables: 1, rows: 2048, cols: 4096 });
    const copy = at(dustMainnet(), H, {
      "first-coins": { entries: 150_000, cols: 4096, changed: [[H - 10, H - 10]] },
      "generation-paths": { changed: [[H - 10, H - 10]] },
    });
    const now = at(copy, H + 2, {
      "first-coins": { changed: [[H + 2, H - 10]], etag: tag(copy, "first-coins", "f1") },
      "first-coins-changes": { entries: 1241, etag: tag(copy, "first-coins-changes", "fc1") },
    });
    expect(changesSince(copy, now)).toEqual({
      dropped: [],
      names: [
        { name: "first-coins", why: "updated", masks: masks(H + 2, "first-coins/0/0") },
        { name: "first-coins-changes", why: "updated", file: { ...entries(8, [1240, 1241]), ifMatch: tag(copy, "first-coins-changes", "fc1") }, masks: [] },
      ],
    });
  });

  it("changed counts appended records: a block that only gained appended records is read again by its changed height", () => {
    // 10,410 → 10,500 first coins, all appended to block 0 (131,072 records at 2,048 rows); no record changed in place.
    const copy = at(dustMainnet(), H, { "first-coins": { changed: [[H - 10]] }, "generation-paths": { changed: [[H - 10, H - 10]] } });
    // The 90 new generation leaves (10,410 to 10,499) are group 40's offsets 170 to 255 (its second half, block 1) and
    // group 41's 0 to 3 (its first half, block 0): both blocks of unit 0 got an appended leaf.
    const appended = at(copy, H + 2, { "first-coins": { entries: 10_500, changed: [[H + 1]] }, "generation-paths": { changed: [[H + 1, H + 1]] } });
    const names = (c: ReturnType<typeof changesSince>) => c.names.map((n) => [n.name, n.masks.map((m) => `${m.table}/${m.block}`)]);
    expect(names(changesSince(copy, appended))).toEqual([
      ["first-coins", ["0/0"]],
      ["generation-paths", ["0/0", "0/1"]],
    ]);
    // A server that left changed at the copy's height for an append would leave the wallet a stale block: the rule is
    // the server's to keep, as the document says.
    const stale = at(copy, H + 2, { "first-coins": { entries: 10_500, changed: [[H - 10]] }, "generation-paths": { changed: [[H - 10, H - 10]] } });
    expect(changesSince(copy, stale).names.map((n) => n.masks.length)).toEqual([0, 0]);
  });

  it("a changed generation unit: its masks and its group roots again, cut at the full groups", () => {
    const copy = at(dustMainnet(), H, { "generation-paths": { changed: [[H - 10, H - 10]] } });
    const now = at(copy, H + 2, { "generation-paths": { changed: [[H + 2, H + 2]], etag: tag(copy, "generation-paths", "g1") } });
    // 10,410 generation records: 40 full groups; unit 0 holds groups 0 to 2,047, so roots 0 to 39 again.
    expect(changesSince(copy, now).names).toEqual([
      {
        name: "generation-paths",
        why: "updated",
        file: { ...entries(32, [0, 40]), ifMatch: tag(copy, "generation-paths", "g1") },
        masks: masks(H + 2, "generation-paths/0/0", "generation-paths/0/1"),
      },
    ]);
  });

  it("a changed generation unit with two tables: that unit's roots across both tables", () => {
    const p = dustMainnet().profile;
    const fc = tablesFor(p, 64, 2_000_000);
    const fcChanged = Array.from({ length: fc.tables }, () => Array<number>(fc.cols / 2048).fill(H - 10));
    // 2,000,000 generation records are 7,813 groups; in two tables of 2,048 rows, table 0 holds 3,907: units 0 and 1.
    const copy = at(dustMainnet(), H, {
      "first-coins": { entries: 2_000_000, ...fc, changed: fcChanged },
      "generation-paths": { tables: 2, rows: 2048, cols: 8192, changed: [Array(4).fill(H - 10), Array(4).fill(H - 10)] },
    });
    const now = at(copy, H + 2, {
      "generation-paths": { changed: [Array(4).fill(H - 10), [H - 10, H - 10, H + 2, H + 2]], etag: tag(copy, "generation-paths", "g2") },
    });
    // Unit 1 of every table is keys 1 × 2,048 × 2 = 4,096 to 8,191; the file holds 7,812 full groups.
    expect(changesSince(copy, now).names).toEqual([
      {
        name: "generation-paths",
        why: "updated",
        file: { ...entries(32, [4096, 7812]), ifMatch: tag(copy, "generation-paths", "g2") },
        masks: masks(H + 2, "generation-paths/1/2", "generation-paths/1/3"),
      },
    ]);
  });

  it("a record appended to one of two tables: only that table's block", () => {
    const copy = at(shieldedMainnet(), H, { commitments: { tables: 2 } });
    // Key 38,053 is in table 38,053 mod 2 = 1; table 0 gained nothing.
    const now = at(copy, H + 1, { commitments: { entries: 38054 } });
    expect(changesSince(copy, now).names[0]!.masks).toEqual(masks(H + 1, "commitments/1/0"));
  });

  it("a changed generation unit while a group became full: the roots read once, the ranges joined", () => {
    const copy = at(dustMainnet(), H, { "generation-paths": { changed: [[H - 10, H - 10]] } });
    // 10,410 → 10,500 first coins: group 40 becomes full (root 40 joins the file) and unit 0 changed.
    const now = at(copy, H + 2, {
      "first-coins": { entries: 10500, changed: [[H + 2]] },
      "generation-paths": { changed: [[H + 2, H + 2]], etag: tag(copy, "generation-paths", "g3") },
    });
    expect(changesSince(copy, now).names.find((n) => n.name === "generation-paths")!.file).toEqual({ ...entries(32, [0, 41]), ifMatch: tag(copy, "generation-paths", "g3") });
  });

  it("new nullifiers: the file's new entries, and no masks of the nullifier table at a sync", () => {
    const copy = shielded50Million();
    const now = at(copy, copy.height + 1, { nullifiers: { entries: 50_000_003, etag: tag(copy, "nullifiers", "n2") } });
    expect(changesSince(copy, now)).toEqual({
      dropped: [],
      names: [{ name: "nullifiers", why: "updated", file: { ...entries(7, [50_000_000, 50_000_003]), ifMatch: tag(copy, "nullifiers", "n2") }, masks: [] }],
    });
  });

  it("a rebuilt or split nullifier table: still no masks at a sync, only the new file entries", () => {
    const copy = shieldedMainnet();
    const now = at(copy, H + 1, { nullifiers: { entries: 38_060, tables: 2, rows: 4096, cols: 2048 } });
    expect(changesSince(copy, now).names.map((n) => [n.name, n.why, n.file?.kind, n.masks.length])).toEqual([["nullifiers", "updated", "entries", 0]]);
  });

  it("a wallet that reads its history, syncs, then reads it again: no step lists nullifier masks, and the second read downloads every block served at its own height, the block written since the first read among them", () => {
    // One nullifier table of 2,048 rows: 245,760 records a block.
    const table = (entries: number, cols: number) => ({ nullifiers: { entries, tables: 1, rows: 2048, cols } });
    const first = at(shieldedMainnet(), 1000, table(100, 2048));
    const sync = at(first, 1010, table(245_760, 2048));
    const second = at(sync, 1020, table(245_765, 4096));
    // The first read downloads block 0, holding 100 records.
    expect(nullifierReadMasks(first)).toEqual(masks(1000, "nullifiers/0/0"));
    // Its sync, then its return: the file's new entries, never a nullifier mask.
    for (const [copy, now] of [[first, sync], [sync, second], [first, second]] as const) {
      const n = changesSince(copy, now).names.find((x) => x.name === "nullifiers")!;
      expect(n.masks).toEqual([]);
      expect(n.file).toEqual({ ...entries(7, [copy.names.nullifiers!.entries!, now.names.nullifiers!.entries!]), ifMatch: now.names.nullifiers!.etag });
    }
    // Block 0 gained 245,660 records since the first read; the second read takes its masks again, at height 1,020.
    expect(nullifierReadMasks(second)).toEqual(masks(1020, "nullifiers/0/0", "nullifiers/0/1"));
  });

  it("a rebuild (rows change): every block of the new shape, whatever was appended", () => {
    const copy = at(shieldedMainnet(), H, { commitments: { entries: 100_000, cols: 4096 } });
    // At 4,096 rows one block holds 167,936 records: the appended record alone would be in block 0 of the new shape,
    // but every record moved, so every block served is read again (here the one).
    const now = at(copy, H + 1, { commitments: { entries: 100_001, rows: 4096, cols: 2048 } });
    expect(changesSince(copy, now).names[0]).toEqual({
      name: "commitments",
      why: "rebuilt",
      file: { ...entries(36, [100_000, 100_001]), ifMatch: now.names.commitments!.etag },
      masks: masks(H + 1, "commitments/0/0"),
    });
    const bigger = at(copy, H + 1, { commitments: { entries: 100_001, rows: 2048, cols: 6144 }, paths: {} });
    expect(changesSince(copy, bigger).names[0]).toMatchObject({ why: "updated", masks: masks(H + 1, "commitments/0/1", "commitments/0/2") });
  });

  it("a copy that served more blocks than now: another layout of the same shape, every block again", () => {
    // A server never narrows a layout it serves; a copy of 3 blocks and a manifest of 2 are of two layouts.
    const copy = at(shieldedMainnet(), H, { commitments: { entries: 100_000, cols: 6144 } });
    const now = at(copy, H + 1, { commitments: { entries: 100_001, cols: 4096 } });
    expect(changesSince(copy, now).names[0]).toMatchObject({ why: "rebuilt", masks: masks(H + 1, "commitments/0/0", "commitments/0/1") });
  });

  it("a split (tables change): every block of every table", () => {
    const s = shieldedMainnet();
    const now = at(s, H + 1, { commitments: { entries: 38054, tables: 2 } });
    expect(changesSince(s, now).names[0]).toMatchObject({
      name: "commitments",
      why: "rebuilt",
      file: entries(36, [38053, 38054]),
      masks: masks(H + 1, "commitments/0/0", "commitments/1/0"),
    });
  });

  it("another profile: every block of every table again", () => {
    const s = shieldedMainnet();
    const other: Manifest = { ...s, profile: { ...s.profile, name: "ipir-sp-1-previous" } };
    expect(changesSince(other, s).names.map((n) => [n.name, n.why, n.masks.length])).toEqual([
      ["commitments", "rebuilt", 1],
      ["paths", "rebuilt", 2],
    ]);
  });

  it("a new ledger era: every Dust file and mask from the start, the copy dropped", () => {
    const copy = dustMainnet();
    // The new era's files: every etag of its own era.
    const era = { ...copy, eraFirstHeight: H + 1 };
    const now = at(copy, H + 10, {
      spends: { entries: 10, etag: tag(era, "spends", "s3") },
      paths: { leaves: 12, rows: 2048, cols: 4096, etag: tag(era, "paths", "p3") },
      "first-coins": { entries: 3, changed: [[H + 10]], etag: tag(era, "first-coins", "f3") },
      "first-coins-changes": { entries: 0, etag: tag(era, "first-coins-changes", "fc3") },
      "generation-paths": { changed: [[H + 10, H + 10]], etag: tag(era, "generation-paths", "g4") },
      "date-map": { entries: 1, etag: tag(era, "date-map", "d3") },
    }, { eraFirstHeight: era.eraFirstHeight });
    expect(changesSince(copy, now)).toEqual({
      restart: "era",
      dropped: ["spends", "paths", "first-coins", "first-coins-changes", "generation-paths", "date-map"],
      names: [
        { name: "spends", why: "new", file: { kind: "chunks", from: 0, chunk: 0, indexBytes: [0, 8], skip: 0, ifMatch: tag(era, "spends", "s3") }, masks: [] },
        { name: "paths", why: "new", masks: masks(H + 10, "paths/0/0", "paths/0/1") },
        { name: "first-coins", why: "new", file: { ...entries(4, [0, 3]), ifMatch: now.names["first-coins"]!.etag }, masks: masks(H + 10, "first-coins/0/0") },
        { name: "first-coins-changes", why: "new", masks: [] },
        { name: "generation-paths", why: "new", masks: masks(H + 10, "generation-paths/0/0", "generation-paths/0/1") },
        { name: "date-map", why: "new", file: { kind: "whole", ifMatch: tag(era, "date-map", "d3") }, masks: [] },
      ],
    });
  });

  it("a new genesis: everything from the start, though its heights start again", () => {
    const copy = shieldedMainnet();
    // Another chain's files: every etag of its own genesis.
    const other = { ...copy, genesis: h("another chain") };
    const now = at(
      copy,
      30,
      {
        commitments: { entries: 5, etag: tag(other, "commitments", "another chain commitments") },
        nullifiers: { entries: 2, etag: tag(other, "nullifiers", "another chain nullifiers") },
        paths: { etag: tag(other, "paths", "another chain paths") },
        "date-map": { etag: tag(other, "date-map", "another chain date-map") },
      },
      { genesis: other.genesis },
    );
    const c = changesSince(copy, now);
    expect(c.restart).toBe("genesis");
    expect(c.dropped).toEqual(["commitments", "nullifiers", "paths", "date-map"]);
    expect(c.names.map((n) => [n.name, n.why, n.file?.kind, n.masks.length])).toEqual([
      ["commitments", "new", "entries", 1],
      ["nullifiers", "new", "entries", 0],
      ["paths", "new", undefined, 2],
      ["date-map", "new", "whole", 0],
    ]);
    expect(c.names[0]!.file).toEqual({ ...entries(36, [0, 5]), ifMatch: now.names.commitments!.etag });
    expect(c.names[1]!.file).toEqual({ ...entries(7, [0, 2]), ifMatch: now.names.nullifiers!.etag });
  });

  it("a name that appeared is read whole; a name that disappeared is dropped", () => {
    const s = shieldedMainnet();
    const without = at(s, H - 1, { paths: null });
    expect(changesSince(without, s)).toEqual({
      dropped: [],
      names: [{ name: "paths", why: "new", file: { ...entries(32, [0, 148]), ifMatch: s.names.paths!.etag }, masks: masks(H, "paths/0/0", "paths/0/1") }],
    });
    expect(changesSince(s, at(s, H + 1, { nullifiers: null }))).toEqual({ dropped: ["nullifiers"], names: [] });
    const withoutNullifiers = at(s, H - 1, { nullifiers: null });
    expect(changesSince(withoutNullifiers, s).names.map((n) => [n.name, n.why, n.file, n.masks])).toEqual([
      ["nullifiers", "new", { ...entries(7, [0, 38053]), ifMatch: s.names.nullifiers!.etag }, []],
    ]);
  });

  it("the spend file from the chunk holding the wallet's next entry; the date map whole when it changed", () => {
    const d = dustMainnet();
    const now = at(d, H + 1, { spends: { entries: 923_160, etag: tag(d, "spends", "s1") }, "date-map": { entries: 20, etag: tag(d, "date-map", "d1") } });
    expect(changesSince(d, now).names).toEqual([
      { name: "spends", why: "updated", file: { kind: "chunks", from: 923_157, chunk: 225, indexBytes: [1800, 1808], skip: 1557, ifMatch: tag(d, "spends", "s1") }, masks: [] },
      { name: "date-map", why: "updated", file: { kind: "whole", ifMatch: tag(d, "date-map", "d1") }, masks: [] },
    ]);
    const aligned = at(d, H, { spends: { entries: 921_600 } });
    expect(changesSince(aligned, now).names[0]!.file).toMatchObject({ from: 921_600, chunk: 225, skip: 0 });
  });

  it("refuses two modules, a manifest older than the copy, and a count that went down on the same chain and era", () => {
    const s = shieldedMainnet();
    expect(() => changesSince(s, dustMainnet())).toThrow(/a mod-shielded copy and a mod-dust manifest/);
    expect(() => changesSince(s, at(s, H - 1))).toThrow(/older than the copy/);
    expect(() => changesSince(s, at(s, H + 1, { nullifiers: { entries: 38000 } }))).toThrow(/nullifiers: entries went from 38053 to 38000/);
    expect(() => changesSince(s, at(s, H + 1, { commitments: { entries: 38000 } }))).toThrow(/tree's size went from 38053 to 38000|entries went from/);
  });
});
