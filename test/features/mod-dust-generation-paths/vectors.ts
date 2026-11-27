import { GENERATION_PATHS_NAME } from "../../../src/features/mod-dust-generation-paths/mod-dust-generation-paths.js";
import { GROUP_SIZE, merklePath, NODE_BYTES } from "../../../src/private-sync/merkle/index.js";
import { changesSince, IPIR_SP_1, type Manifest, parseManifest, pathOf, treeSize } from "../../../src/private-sync/tables/index.js";
import { tempFolder } from "../../private-sync/tables/module/harness.js";
import { groupRecord } from "../../private-sync/tables/module/paths/group-table.js";
import { elementBytes } from "../mod-dust-first-coins/ledger.js";
import { ledgerHash } from "../mod-dust-paths/dust-chain.js";
import { follow, generationCore } from "./core.js";
import { GenerationChain } from "./generation-chain.js";
import { GENERATION_TREE } from "./generation-wallet.js";

/**
 * The generation path vectors (`test/private-sync/vectors/dust-generation-path/`), made from a small generation chain
 * whose leaves and roots are the ledger's: at height 4 two full groups and an open one (600 first coins); at 5 the Night
 * of first coin 10 (full group 0) is spent; at 6 that of 550 (the open group). `mod-dust`'s core serves it with this
 * submodule and the real first coins on the stand-in engine at `ipir-sp-1`. `write-vectors.ts` writes what
 * {@link generationVectors} gives; `vectors.test.ts` makes it again and holds the files to it.
 */

const NAME = GENERATION_PATHS_NAME;
export const VECTOR_HEIGHTS = [4, 5, 6] as const;
/** The first coins read at each height: in full group 0 (spent at 5), full group 1, and the open group (spent at 6). */
export const VECTOR_INDEXES = [10, 300, 550] as const;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/** The chain of the vectors. */
export function vectorChain(): GenerationChain {
  const chain = new GenerationChain("generation path vectors", 3, ledgerHash);
  chain.add({ coins: 300 }, { coins: 300 }, { coins: 0, spends: [10] }, { coins: 0, spends: [550] });
  return chain;
}

/** `groups.json` and `refresh.json` (see the module comment). */
export async function generationVectors(): Promise<{ groups: unknown; refresh: unknown }> {
  const chain = vectorChain();
  const folder = tempFolder();
  const { core } = generationCore({ chain, folder: folder.path, profile: IPIR_SP_1, hash: ledgerHash });
  const heights: Record<string, unknown>[] = [];
  const manifests = new Map<number, Manifest>();
  try {
    const capture = async (h: number): Promise<void> => {
      const state = core.published();
      const text = Buffer.from(state.manifestAt(h)!.bytes).toString("utf8");
      const manifest = parseManifest("mod-dust", text, [IPIR_SP_1]);
      manifests.set(h, manifest);
      const file = state.file(NAME)!;
      const closedRoots = await file.read(0, file.size);
      const entry = manifest.names[NAME]!;
      const roots = { size: treeSize(manifest, NAME), closedRoots, openRoot: Buffer.from(entry.openRoot!, "hex") };
      const reads = VECTOR_INDEXES.map((index) => {
        const place = pathOf(manifest, NAME, index);
        const record = groupRecord(core, IPIR_SP_1, place.group, NAME);
        const path = merklePath(ledgerHash, roots, index, record, { expectedRoot: Buffer.from(entry.root!, "hex"), tree: GENERATION_TREE });
        return {
          index,
          group: place.group,
          slot: place.offset,
          open: place.open,
          table: place.place.table,
          row: place.place.row,
          blocks: [place.place.firstBlock, place.place.firstBlock + 1],
          leafBlock: place.leafBlock,
          firstColumn: place.place.firstColumn,
          firstCoinRecord: hex(chain.coins.recordAt(index, h)),
          owner: hex(elementBytes(chain.owner(index))),
          leaf: hex(record.subarray((index % GROUP_SIZE) * NODE_BYTES, (index % GROUP_SIZE + 1) * NODE_BYTES)),
          record: hex(record),
          siblings: path.siblings.map(hex),
          goesLeft: path.goesLeft,
          root: hex(path.root),
        };
      });
      heights.push({ height: h, manifest: text, fileGenerationPaths: hex(closedRoots), etag: file.etag, changed: entry.changed, reads });
    };
    core.head(chain.head, VECTOR_HEIGHTS[0]);
    await core.idle();
    await capture(VECTOR_HEIGHTS[0]);
    await follow(core, VECTOR_HEIGHTS[0] + 1, chain.head, capture);
  } finally {
    await core.close();
    folder.done();
  }
  const [first, , third] = VECTOR_HEIGHTS;
  const changes = changesSince(manifests.get(first)!, manifests.get(third)!).names.find((n) => n.name === NAME)!;
  const groups = {
    about:
      "Generation path vectors: the Dust generation tree of 600 first coins (two full groups and an open one) at height 4, after the Night of first coin 10 (full group 0) is spent at 5, and after that of 550 (the open group) at 6; per height the manifest as published, file/generation-paths and its etag, the changed heights, and for first coins 10, 300 and 550 their place, the first-coin record and owner key a wallet hashes its leaf from, the group record decoded, the 32 siblings and the root. Leaves and roots are the ledger's. Written by test/private-sync/vectors/dust-generation-path/write-vectors.ts.",
    heights,
  };
  const refresh = {
    about: "What a wallet holding generation-paths of height 4 reads at height 6 (changesSince): the file's byte ranges, with If-Match the new etag, and the masks of the column blocks whose changed passed 4.",
    copy: first,
    now: third,
    file: changes.file,
    masks: changes.masks.map((m) => m.route),
  };
  return { groups, refresh };
}
