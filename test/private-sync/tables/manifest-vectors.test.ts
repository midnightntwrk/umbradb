import { describe, expect, it } from "vitest";

import {
  blocksHolding,
  blocksOfLeaves,
  callOf,
  changesSince,
  dateStart,
  describeName,
  entryRange,
  fileEntries,
  fileLength,
  groupsOf,
  ManifestError,
  masksToDownload,
  NULLIFIER_RECORD,
  nullifierEntry,
  nullifierReadMasks,
  nullifierRecord,
  parseManifest,
  pathOf,
  readNullifierRecord,
  recordsIn,
  setupInputs,
  spendChunks,
  spendEntry,
  tableOfName,
  tablesOf,
  writeManifest,
} from "../../../src/private-sync/tables/index.js";
import { heldAfter, maskKey, vectorJson, vectorManifest } from "./manifests.js";

/** The client vectors of the manifest, read as a client developer reads them. */
describe("the manifest vectors", () => {
  const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

  it("derived.json: each manifest's files, tables, groups and masks", () => {
    const v = vectorJson("derived.json");
    expect(v.manifests).toHaveLength(4);
    for (const entry of v.manifests) {
      const m = vectorManifest(entry.module, entry.manifest);
      expect(entry.names.map((n: any) => n.name)).toEqual(Object.keys(m.names));
      for (const n of entry.names) {
        const d = describeName(m.module, n.name);
        if (d.fileBytes !== undefined) expect({ entries: fileEntries(m, n.name), bytes: fileLength(m, n.name) }).toEqual(n.file);
        else if (d.chunkEntries !== undefined) expect(spendChunks(m)).toEqual(n.file);
        else expect({ entries: fileEntries(m, n.name) }).toEqual(n.file);
        if (d.tree !== undefined) expect({ ...groupsOf(m, n.name), openGroup: groupsOf(m, n.name).openGroup ?? null }).toEqual(n.groups);
        else expect(n.groups).toBeUndefined();
        if (tableOfName(d) === undefined) {
          expect(n.table).toBeUndefined();
          continue;
        }
        const t = tablesOf(m, n.name);
        const ks = Array.from({ length: t.tables }, (_, k) => k);
        const s = setupInputs(m, n.name, 0);
        expect({
          tables: t.tables,
          rows: t.rows,
          cols: t.cols,
          records: t.records,
          cellsPerRecord: t.geometry.cellsPerRecord,
          blocksPerRecord: t.geometry.blocksPerRecord,
          recordsPerRow: t.geometry.recordsPerRow,
          recordsPerBlock: t.recordsPerBlock,
          recordsPerTable: ks.map((k) => recordsIn(m, n.name, k)),
          blocksHoldingRecords: ks.map((k) => blocksHolding(m, n.name, k)),
          call: callOf(m, n.name),
          setup: { profile: s.profile.name, rows: s.rows, seedHex: hex(s.seed), snapshotHex: hex(s.snapshot) },
        }).toEqual(n.table);
      }
      expect(masksToDownload(m).map((p) => p.route)).toEqual(entry.masks);
      if (m.module === "mod-shielded") expect(nullifierReadMasks(m).map((p) => p.route)).toEqual(entry.nullifierReadMasks);
      else expect(entry.nullifierReadMasks).toBeUndefined();
      // Every table of a name lists every block the route serves, 0 to cols / ring − 1, whichever blocks hold its
      // records: each answer is `cols` wide.
      for (const n of entry.names.filter((x: any) => x.table !== undefined)) {
        const routes = [...entry.masks, ...(entry.nullifierReadMasks ?? [])].filter((r: string) => r.split("/")[2] === n.name);
        for (let k = 0; k < n.table.tables && n.table.records > 0; k++) {
          const blocks = routes.filter((r: string) => Number(r.split("/")[3]) === k).map((r: string) => Number(r.split("/")[4]));
          expect(blocks, `${entry.manifest} ${n.name} table ${k}`).toEqual(Array.from({ length: n.table.cols / m.profile.ring }, (_, b) => b));
        }
      }
    }
    // One manifest whose table 0 holds a block of records more than its other tables: each still lists every block.
    const ahead = v.manifests.find((e: any) => e.manifest === "shielded-table-0-ahead.json");
    expect(ahead.names[0].table.blocksHoldingRecords).toEqual([20, 19, 19]);
    expect(ahead.masks.filter((r: string) => r.includes("/commitments/"))).toHaveLength(60);
  });

  it("derived.json: single entries' bytes, where the spend file is read from, and the date map's pointers", () => {
    const v = vectorJson("derived.json");
    const modules: Record<string, "mod-shielded" | "mod-dust"> = { "shielded-mainnet.json": "mod-shielded", "dust-mainnet.json": "mod-dust" };
    for (const r of v.entryRanges) expect(entryRange(vectorManifest(modules[r.manifest]!, r.manifest), r.name, r.entry)).toEqual(r.bytes);
    const dust = vectorManifest("mod-dust", v.spendEntries.manifest);
    for (const e of v.spendEntries.entries) expect(spendEntry(dust, e.entry)).toEqual(e);
    const { t0, pairs, cases, empty } = v.datePointers;
    for (const c of cases) expect({ date: c.date, stepBackDays: c.stepBackDays, ...dateStart(t0, pairs, c.date, c.stepBackDays) }).toEqual(c);
    expect({ date: empty.date, stepBackDays: empty.stepBackDays, ...dateStart(t0, [], empty.date, empty.stepBackDays) }).toEqual(empty);
  });

  it("derived.json: a group's halves, the block of a leaf and the blocks new leaves change", () => {
    const { leafBlocks, newLeaves } = vectorJson("derived.json").groupHalves;
    const modules: Record<string, "mod-shielded" | "mod-dust"> = {
      "shielded-mainnet.json": "mod-shielded",
      "shielded-50-million.json": "mod-shielded",
      "dust-mainnet.json": "mod-dust",
    };
    expect(leafBlocks.length).toBeGreaterThanOrEqual(5);
    for (const v of leafBlocks) {
      const p = pathOf(vectorManifest(modules[v.manifest]!, v.manifest), v.name, v.position);
      expect({ ...v, group: p.group, offset: p.offset, table: p.place.table, blocks: [p.place.firstBlock, p.place.lastBlock], leafBlock: p.leafBlock }).toEqual(v);
    }
    expect(newLeaves.length).toBeGreaterThanOrEqual(8);
    for (const v of newLeaves) {
      expect(blocksOfLeaves(vectorManifest(modules[v.manifest]!, v.manifest), v.name, v.leaves).map((p) => p.route), JSON.stringify(v)).toEqual(v.masks);
    }
  });

  it("derived.json: nullifier entries and records, and what a record read at a position says of a wallet's nullifier", () => {
    const { records, reads } = vectorJson("derived.json").nullifierRecords;
    const bytes = (h: string): Uint8Array => Uint8Array.from(Buffer.from(h, "hex"));
    for (const r of records) {
      expect(hex(nullifierEntry(bytes(r.nullifierHex)))).toBe(r.entryHex);
      expect(hex(nullifierRecord(bytes(r.nullifierHex), r.height, r.transactionIndex))).toBe(r.recordHex);
    }
    expect(reads.some((r: any) => r.found === null)).toBe(true);
    // A record read as the 34 bytes of its cells: the spend when the last byte is zero, refused when it is not.
    expect(reads.filter((r: any) => r.recordHex.length === 2 * NULLIFIER_RECORD.cellsBytes).map((r: any) => r.refused === true)).toEqual([false, true]);
    for (const r of reads) {
      if (r.refused === true) expect(() => readNullifierRecord(bytes(r.recordHex), bytes(r.nullifierHex)), r.recordHex).toThrow(RangeError);
      else expect(readNullifierRecord(bytes(r.recordHex), bytes(r.nullifierHex)) ?? null).toEqual(r.found);
    }
  });

  it("changes.json: what a wallet reads again, from its copy's manifest and the one it reads now", () => {
    const v = vectorJson("changes.json");
    expect(v.cases.length).toBeGreaterThanOrEqual(15);
    for (const c of v.cases) {
      const copy = parseManifest(c.module, c.copy);
      const now = parseManifest(c.module, c.now);
      expect(writeManifest(copy)).toBe(c.copy);
      expect(writeManifest(now)).toBe(c.now);
      expect(JSON.parse(JSON.stringify(changesSince(copy, now)))).toEqual(c.expect);
      // Whatever was recorded, a wallet that applies it ends with the masks a fresh wallet downloads.
      expect(heldAfter(copy, now), c.name).toEqual(new Set(masksToDownload(now).map(maskKey)));
    }
  });

  it("refusals.json: each manifest is refused, the problem named in its field", () => {
    const v = vectorJson("refusals.json");
    expect(v.cases.length).toBeGreaterThanOrEqual(20);
    for (const c of v.cases) {
      let error: unknown;
      try {
        parseManifest(c.module, c.manifest);
      } catch (e) {
        error = e;
      }
      expect(error, c.why).toBeInstanceOf(ManifestError);
      expect((error as ManifestError).issues.some((i) => i.includes(c.field)), `${c.why}: ${(error as ManifestError).message}`).toBe(true);
    }
  });
});
