import { GENERATION_PATHS_NAME } from "../../../src/features/mod-dust-generation-paths/mod-dust-generation-paths.js";
import { GROUP_SIZE, type MerklePath, NODE_BYTES, type TreeHash, type TreeId } from "../../../src/private-sync/merkle/index.js";
import {
  type BuiltRequest,
  changesSince,
  firstCoinRecordParts,
  type Manifest,
  type PathPlace,
  type PlannedCall,
  type Profile,
  type RequestScheme,
  recordRuns,
  treeSize,
} from "../../../src/private-sync/tables/index.js";
import { type GroupRead, PathWallet } from "../../private-sync/tables/module/paths/path-wallet.js";
import { recordLeaf } from "../mod-dust-first-coins/ledger.js";

/**
 * The test wallet's half of a generation path, over HTTP through UmbraDB's own listener (the module library's path
 * wallet, for the name `generation-paths` of `mod-dust`): the group roots of `file/generation-paths` read whole, or, for
 * a returning wallet, only the changed units' entries `changesSince` lists, with `If-Match` the manifest's `etag`; its
 * first coins' groups in full padded calls, at every sync in one call whether or not a fee follows, a fee's path taken
 * from that read; each slot checked against the leaf the wallet hashes from its own first-coin record and key; the path
 * assembled without a memo (the tree is named `inPlace`) against the manifest's `root`.
 */

/** How the wallet names the generation tree: changed in place, so it takes no memo. */
export const GENERATION_TREE: TreeId = Object.freeze({ name: "test-chain/era-3/dust-generations", inPlace: true });

export class GenerationWallet {
  readonly paths: PathWallet;

  constructor(base: string, profile: Profile, hash: TreeHash) {
    this.paths = new PathWallet(base, profile, hash, "mod-dust", GENERATION_PATHS_NAME);
  }

  /** The group roots held: `file/generation-paths` as at the manifest the wallet read them with. */
  get roots(): Uint8Array {
    return this.paths.roots;
  }

  set roots(roots: Uint8Array) {
    this.paths.roots = roots;
  }

  manifest(height: number): Promise<Manifest> {
    return this.paths.manifest(height);
  }

  async #get(path: string, headers: Record<string, string>): Promise<Response> {
    this.paths.asked.push({ method: "GET", path, bytes: 0 });
    return fetch(`${this.paths.base}/${path}`, { headers });
  }

  /** Reads `file/generation-paths` whole with `If-Match` the manifest's `etag`; keeps it when the answer is 200. */
  async readRoots(manifest: Manifest): Promise<number> {
    const response = await this.#get(`file/${GENERATION_PATHS_NAME}`, { "if-match": `"${manifest.names[GENERATION_PATHS_NAME]!.etag}"` });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (response.status === 200) this.roots = bytes;
    return response.status;
  }

  /**
   * Brings the roots held from `copy`'s height to `now`'s: the file's entries `changesSince` lists (the new ones and every
   * changed unit's), each range read with `If-Match` `now`'s `etag`. Returns the byte ranges read and the masks listed.
   */
  async refresh(copy: Manifest, now: Manifest): Promise<{ readonly ranges: readonly (readonly [number, number])[]; readonly masks: readonly string[] }> {
    const changes = changesSince(copy, now).names.find((n) => n.name === GENERATION_PATHS_NAME);
    if (changes === undefined) throw new Error("no changes of generation-paths listed");
    const full = Math.floor(treeSize(now, GENERATION_PATHS_NAME) / GROUP_SIZE);
    const roots = new Uint8Array(full * NODE_BYTES);
    roots.set(this.roots.subarray(0, Math.min(this.roots.length, roots.length)));
    const ranges: [number, number][] = [];
    const file = changes.file;
    if (file !== undefined) {
      if (file.kind !== "entries") throw new Error(`a read of kind ${file.kind} of generation-paths`);
      for (const [start, end] of file.bytes) {
        if (end <= start) continue;
        const response = await this.#get(`file/${GENERATION_PATHS_NAME}`, { range: `bytes=${start}-${end - 1}`, "if-match": `"${file.ifMatch}"` });
        if (response.status !== 206 && response.status !== 200) throw new Error(`a range of generation-paths: ${response.status}`);
        roots.set(new Uint8Array(await response.arrayBuffer()), start);
        ranges.push([start, end]);
      }
    }
    this.roots = roots;
    return { ranges, masks: changes.masks.map((m) => m.route) };
  }

  /** Downloads the masks of every block of `generation-paths` holding records, in their order. */
  downloadMasks(manifest: Manifest): Promise<Uint8Array[]> {
    return this.paths.downloadMasks(manifest);
  }

  /** Reads the groups of `indexes` in full padded calls at `manifest`'s height. */
  async readGroups<R extends BuiltRequest>(
    manifest: Manifest,
    indexes: readonly number[],
    scheme: RequestScheme<R>,
    decode: (read: { place: PathPlace; plan: PlannedCall; request: R; answer: Uint8Array }) => Promise<Uint16Array> | Uint16Array,
  ): Promise<{ readonly groups: readonly GroupRead[]; readonly calls: number; readonly callBytes: number[] }> {
    return this.paths.readGroups(manifest, indexes, scheme, decode);
  }

  /**
   * A sync's read of `generation-paths` at `manifest`'s height, made at every sync in the same step as the `paths` check,
   * whether or not a fee follows: the masks of every block holding records, and the groups of `indexes` (the generation
   * leaves of the Dust the wallet may spend) in one padded call, of the same size with none. A read made only to pay a
   * fee would tell the server, by its time, that a Dust spend follows.
   */
  async sync<R extends BuiltRequest>(
    manifest: Manifest,
    indexes: readonly number[],
    scheme: RequestScheme<R>,
    decode: (read: { place: PathPlace; plan: PlannedCall; request: R; answer: Uint8Array }) => Promise<Uint16Array> | Uint16Array,
  ): Promise<{ readonly manifest: Manifest; readonly groups: readonly GroupRead[] }> {
    await this.downloadMasks(manifest);
    const { groups, calls } = await this.readGroups(manifest, indexes, scheme, decode);
    if (calls !== 1) throw new Error(`a sync's read of generation-paths took ${calls} calls`);
    return { manifest, groups };
  }

  /**
   * The generation path of first coin `index` to pay a fee, from the group the last sync read (`synced`): no request of
   * its own. Refused when that sync did not read it.
   */
  feePath(synced: { readonly manifest: Manifest; readonly groups: readonly GroupRead[] }, index: number, firstCoinRecord: Uint8Array, owner: bigint): MerklePath {
    const group = synced.groups.find((g) => g.position === index);
    if (group === undefined) throw new Error(`the sync at ${synced.manifest.height} did not read the generation group of ${index}`);
    return this.path(synced.manifest, index, group.record, firstCoinRecord, owner);
  }

  /**
   * The path of first coin `index` at `manifest`'s height: its slot must hold the leaf the wallet hashes from its own
   * first-coin record and key (`owner`), and the path, assembled from the roots held without a memo, must lead to the
   * manifest's `root`.
   */
  path(manifest: Manifest, index: number, record: Uint8Array, firstCoinRecord: Uint8Array, owner: bigint): MerklePath {
    const leaf = recordLeaf(owner, firstCoinRecordParts(firstCoinRecord));
    return this.paths.assemble(manifest, index, record, leaf, { tree: GENERATION_TREE });
  }
}

/** The cells of `record`, group `group`'s 8,192 bytes, in a row of `blocks` column blocks: what decoding its row gives. */
export function cellsOfGroup(profile: Profile, manifest: Manifest, group: number, record: Uint8Array): Uint16Array {
  const entry = manifest.names[GENERATION_PATHS_NAME]!;
  const cells = new Uint16Array(entry.cols!);
  for (const run of recordRuns(profile, 8192, { rows: entry.rows!, tables: entry.tables! }, group, record)) cells.set(run.cells, run.col);
  return cells;
}
