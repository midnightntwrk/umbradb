import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { type NameSpec, SMALL, TestChain } from "./chain.js";
import { expectFollowedEqualsWhole, follow, startFollower } from "./harness.js";
import { StandInEngine } from "./stand-in-engine.js";

/**
 * The committed test chains of the table follower (`test/private-sync/vectors/table-follow/`), one a sync module, under
 * the small profile `SMALL`: their names start near the edges a chain block crosses (an open block a few records short
 * of full), first coins and generation leaves are rewritten in place. The files are the data a later change that
 * follows tables at past heights replays. Each equals the chain its stream draws, and followed block by block over the
 * stand-in engine every height equals tables built whole. `UMBRADB_WRITE_VECTORS=1` writes them instead.
 */

const VECTORS = new URL("../../vectors/table-follow/", import.meta.url);
const WRITE = process.env.UMBRADB_WRITE_VECTORS === "1";

const CHAINS: readonly { file: string; stream: string; names: readonly NameSpec[]; heights: number }[] = [
  {
    file: "shielded.json",
    stream: "table-follow vector mod-shielded",
    heights: 30,
    names: [
      // 1,280 records fill a block at 256 rows under SMALL: the open block is 20 short.
      { name: "commitments", layout: "records", recordBytes: 98, initial: 1260, appended: [0, 12] },
      { name: "nullifiers", layout: "records", recordBytes: 33, nullifiers: true, initial: 300, appended: [0, 12] },
      { name: "paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "commitments" },
    ],
  },
  {
    file: "dust.json",
    stream: "table-follow vector mod-dust",
    heights: 30,
    names: [
      { name: "paths", layout: "groups", recordBytes: 8192, initial: 250, appended: [0, 12] },
      // 2,048 first coins fill a block at 256 rows under SMALL: the open block is 8 short.
      { name: "first-coins", layout: "records", recordBytes: 64, initial: 2040, appended: [0, 6], rewrites: { count: [0, 2], offset: 60, length: 4 } },
      { name: "generation-paths", layout: "groups", recordBytes: 8192, initial: 0, appended: [0, 0], sameAs: "first-coins", rewrites: { count: [0, 2], offset: 0, length: 32 } },
    ],
  },
];

describe("the committed test chains of the table follower", () => {
  for (const { file, stream, names, heights } of CHAINS) {
    it(`${file} is the chain its stream draws, and followed it equals tables built whole at every height`, async () => {
      const drawn = new TestChain(stream, names, 100).grow(heights);
      const text = `${JSON.stringify(drawn.toJson(SMALL), null, 1)}\n`;
      if (WRITE) {
        mkdirSync(VECTORS, { recursive: true });
        writeFileSync(new URL(file, VECTORS), text);
      }
      const committed = readFileSync(new URL(file, VECTORS), "utf8");
      expect(committed === text, `${file} differs from the chain its stream draws`).toBe(true);
      const json = JSON.parse(committed);
      expect(json.profile).toEqual({ ...SMALL });
      const chain = TestChain.fromJson(json);
      expect(chain.height).toBe(100 + heights);
      const engine = new StandInEngine({ profile: SMALL });
      const follower = await startFollower(chain, engine, SMALL);
      await expectFollowedEqualsWhole(follower, chain, SMALL);
      const opened: string[] = [];
      for (let h = 101; h <= chain.height; h++) {
        const published = await follow(follower, chain, h);
        for (const n of published.names) if (n.blocks.some((b) => b.block > 0)) opened.push(n.name);
        await expectFollowedEqualsWhole(follower, chain, SMALL);
      }
      // The chain crosses the edge it starts near.
      expect(opened).toContain(file === "shielded.json" ? "commitments" : "first-coins");
      follower.close();
    });
  }
});
