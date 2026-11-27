import { createHash } from "node:crypto";

import type { ReadHandle } from "../../../src/db/api.js";
import { type AnyBinaryRoute, RouteError } from "../../../src/modules/route.js";
import { listenModuleApi, type ModuleApiServer } from "../../../src/runner/api-socket.js";
import { ApiRoutes, ModuleApi } from "../../../src/runner/module-api.js";
import { GROUP_SIZE, type MerklePath, merklePath, NODE_BYTES, type TreeHash, type UpperMemo } from "../../../src/private-sync/merkle/index.js";
import {
  assembleCall,
  type BuiltRequest,
  type Manifest,
  masksRoute,
  masksToDownload,
  parseManifest,
  pathOf,
  type PathPlace,
  type PlannedCall,
  planCalls,
  type Profile,
  queryRoute,
  type RequestScheme,
  type RouteRefusal,
  recordOfRow,
  splitAnswers,
  treeSize,
} from "../../../src/private-sync/tables/index.js";
import { fileRoute, heightManifestRoute, manifestRoute, type SyncModuleCore } from "../../../src/private-sync/tables/module/index.js";
import type { StandInTable } from "../../private-sync/tables/follow/stand-in-engine.js";
import { filler, standInScheme } from "../../private-sync/tables/stand-in.js";
import { rowCells } from "./core.js";

/**
 * The test wallet's half of a shielded spend's path, over HTTP through UmbraDB's own listener: the manifest of a height,
 * the group roots of `file/paths` (from the count held), the masks of every block of `paths` holding records, its coin's
 * group in a padded call, the record cut from the decoded row, its slot checked against its own commitment, and the
 * path assembled against the manifest's `root`.
 */

const toError = (r: RouteRefusal): RouteError => new RouteError(r.kind, r.code, r.message, { http: { status: r.status, headers: r.headers, body: r.body } });

/** Serves `core`'s five routes under `/mod-shielded` on a free port. */
export async function serve(core: SyncModuleCore, profile: Profile): Promise<{ server: ModuleApiServer; base: string }> {
  const routes = new ApiRoutes();
  const registration = routes.open("mod-shielded");
  const binary: readonly AnyBinaryRoute[] = [manifestRoute(core, toError), heightManifestRoute(core, toError), fileRoute(core, toError)];
  for (const route of binary) registration.registry.binaryRoute(route);
  registration.registry.binaryRoute(masksRoute(core.served, core.masks, toError, { profile }));
  registration.registry.binaryQueryRoute(queryRoute(core.served, core.answerer, toError, { profile }));
  registration.close();
  routes.check();
  // The envelope's chain data view reads the block hash of the read's height: the module's routes read nothing else.
  const read: ReadHandle = Object.freeze({ height: 7n, query: async () => [{ hash: new Uint8Array(32).fill(0xab) }] });
  const api = new ModuleApi(routes, { db: { read: (body) => body(read) }, timeoutMs: 30_000, onError: () => undefined });
  const server = await listenModuleApi(api, "127.0.0.1:0");
  return { server, base: `http://127.0.0.1:${server.port}/mod-shielded` };
}

/** What a wallet's requests to the server were: the routes it asked, for the privacy checks. */
export interface Asked {
  readonly method: string;
  readonly path: string;
  readonly bytes: number;
}

export class PathWallet {
  readonly base: string;
  readonly profile: Profile;
  readonly hash: TreeHash;
  /** Every request made, in order. */
  readonly asked: Asked[] = [];
  /** The group roots held: a prefix of `file/paths`. */
  roots: Uint8Array = new Uint8Array(0);

  constructor(base: string, profile: Profile, hash: TreeHash) {
    this.base = base;
    this.profile = profile;
    this.hash = hash;
  }

  async #get(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(`${this.base}/${path}`, init);
    const body = init.body as Uint8Array | undefined;
    this.asked.push({ method: init.method ?? "GET", path, bytes: body?.byteLength ?? 0 });
    return response;
  }

  async #bytes(path: string, init: RequestInit = {}): Promise<Uint8Array> {
    const response = await this.#get(path, init);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (response.status !== 200 && response.status !== 206) throw new Error(`${init.method ?? "GET"} ${path}: ${response.status} ${Buffer.from(bytes).toString()}`);
    return bytes;
  }

  /** The manifest of `height`. */
  async manifest(height: number): Promise<Manifest> {
    return parseManifest("mod-shielded", Buffer.from(await this.#bytes(`${height}/manifest`)).toString("utf8"), [this.profile]);
  }

  /** Brings the group roots held to `manifest`'s full groups: only the entries past those held are read. */
  async refreshRoots(manifest: Manifest): Promise<number> {
    const full = Math.floor(treeSize(manifest, "paths") / GROUP_SIZE);
    const held = this.roots.length / NODE_BYTES;
    if (full <= held) return 0;
    const range = `bytes=${held * NODE_BYTES}-${full * NODE_BYTES - 1}`;
    const added = await this.#bytes("file/paths", { headers: { range } });
    const roots = new Uint8Array(full * NODE_BYTES);
    roots.set(this.roots);
    roots.set(added, held * NODE_BYTES);
    this.roots = roots;
    return full - held;
  }

  /** Downloads the masks of every block of `paths` holding records, as a wallet does at each sync, in their order. */
  async downloadMasks(manifest: Manifest): Promise<Uint8Array[]> {
    const masks: Uint8Array[] = [];
    for (const part of masksToDownload(manifest, ["paths"])) masks.push(await this.#bytes(`${part.route}?genesis=${manifest.genesis}`));
    return masks;
  }

  /** Reads group of `position` in a full padded call at `manifest`'s height; `decode` gives the real request's row cells. */
  async readGroup<R extends BuiltRequest>(
    manifest: Manifest,
    position: number,
    scheme: RequestScheme<R>,
    decode: (read: { place: PathPlace; plan: PlannedCall; request: R; answer: Uint8Array }) => Promise<Uint16Array> | Uint16Array,
  ): Promise<{ readonly record: Uint8Array; readonly place: PathPlace; readonly callBytes: number }> {
    const place = pathOf(manifest, "paths", position);
    const [plan] = planCalls(manifest, "paths", [{ table: place.place.table, row: place.place.row }], "full");
    const call = await assembleCall(plan!, scheme);
    const answer = await this.#bytes(`${manifest.height}/query/paths?genesis=${manifest.genesis}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: call.body as Uint8Array<ArrayBuffer>,
    });
    const answers = splitAnswers(plan!, answer);
    const real = answers.findIndex((a) => a.real);
    const cells = await decode({ place, plan: plan!, request: call.requests[real]!, answer: answers[real]!.answer });
    const entry = manifest.names.paths!;
    const record = recordOfRow(this.profile, 8192, { rows: entry.rows!, tables: entry.tables! }, place.group, cells);
    return { record, place, callBytes: call.body.byteLength };
  }

  /**
   * The path of `position` at `manifest`'s height from `record` and the roots held: the slot must hold `own` (all 32
   * bytes), and the path must lead to the manifest's root.
   */
  assemble(manifest: Manifest, position: number, record: Uint8Array, own: Uint8Array, options: { memo?: UpperMemo; tree?: { name: string } } = {}): MerklePath {
    const slot = position % GROUP_SIZE;
    const held = record.subarray(slot * NODE_BYTES, (slot + 1) * NODE_BYTES);
    if (!Buffer.from(held).equals(Buffer.from(own))) throw new Error(`the record's slot ${slot} does not hold the wallet's commitment`);
    const entry = manifest.names.paths!;
    const roots = { size: treeSize(manifest, "paths"), closedRoots: this.roots, openRoot: Uint8Array.from(Buffer.from(entry.openRoot!, "hex")) };
    return merklePath(this.hash, roots, position, record, { expectedRoot: Uint8Array.from(Buffer.from(entry.root!, "hex")), ...options });
  }
}

/** The stand-in's scheme behind the wallet's seam: a request of the row in the clear. */
export const STAND_IN_SCHEME = standInScheme;

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/**
 * The stand-in's "decoding" of an answer (it carries no cells, only a digest of them): the row's cells as the table
 * held them at the manifest's height (its cells now, the blocks served then, the leaves past the tree's size then
 * zero), accepted only when the answer is the one the stand-in gives for those cells and this request. A row holding
 * one group only (the tests' shapes).
 */
export function standInDecode(table: StandInTable, profile: Profile, manifest: Manifest, read: { place: PathPlace; request: { bytes: Uint8Array }; answer: Uint8Array }): Uint16Array {
  const entry = manifest.names.paths!;
  const blocks = entry.cols! / profile.ring;
  const now = rowCells(table, profile, read.place.place.row).subarray(0, blocks * profile.ring);
  const cells = Uint16Array.from(now);
  const size = treeSize(manifest, "paths");
  const filled = Math.min(GROUP_SIZE, Math.max(0, size - read.place.group * GROUP_SIZE));
  const cellsPerLeaf = NODE_BYTES / profile.cellBytes;
  cells.fill(0, read.place.place.firstColumn + filled * cellsPerLeaf, read.place.place.firstColumn + GROUP_SIZE * cellsPerLeaf);
  const want = filler(`answer/${sha(new Uint8Array(cells.buffer))}/${sha(read.request.bytes)}`, read.answer.byteLength);
  if (!Buffer.from(want).equals(Buffer.from(read.answer))) throw new Error("the stand-in's answer is not the one these cells give");
  return cells;
}
