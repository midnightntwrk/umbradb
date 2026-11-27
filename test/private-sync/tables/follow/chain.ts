import { createHash } from "node:crypto";

import type { BlockChanges, NameLayout, RecordSource, Rewrite, SourcePiece } from "../../../../src/private-sync/tables/follow/index.js";
import { NULLIFIER_BYTES, NULLIFIER_RECORD, nullifierRecord, type Profile } from "../../../../src/private-sync/tables/index.js";
import { seeded } from "../random.js";

/**
 * A test chain for the follower: per height and name, the records appended and the rewrites in place, drawn from a
 * named stream (a seeded generator), and the records of a name at any height as a `RecordSource`.
 */

/**
 * A small profile of the follower's tests: ring 256, so a column block is 256 rows × 256 columns, a group's record
 * 16 blocks (16 leaves a block), and a table at most 2^20 cells: names split at a few thousand records. Not a profile
 * of the design.
 */
export const SMALL: Profile = Object.freeze({
  name: "small",
  ring: 256,
  cellBytes: 2,
  maxRows: 1024,
  maxCells: 2 ** 20,
  callRequests: 32,
  headerBytes: 36,
  keyBytes: 64,
  queryBits: 49,
  answerBits: 22,
  answerDigestBytes: 32,
  maskBits: 58,
  packingBytes: 1000,
});

/** How a name of the chain changes. */
export interface NameSpec {
  readonly name: string;
  readonly layout: NameLayout;
  readonly recordBytes: number;
  /** Items at the start height. */
  readonly initial: number;
  /** Items appended in each chain block, from the first to the second. */
  readonly appended: readonly [number, number];
  /** Rewrites in each chain block, each `length` bytes at `offset` of a record or leaf held. */
  readonly rewrites?: { readonly count: readonly [number, number]; readonly offset: number; readonly length: number };
  /**
   * Records that are nullifier records (`recordBytes` 33): each the record of a drawn nullifier, spent at the block's
   * height, its transaction index the record's key. Other records are drawn bytes.
   */
  readonly nullifiers?: boolean;
  /** Leaves: appended as many as another name's records in the same block (`paths` after `commitments`). */
  readonly sameAs?: string;
}

type Items = Uint8Array[];

export class TestChain {
  readonly start: number;
  readonly specs: ReadonlyMap<string, NameSpec>;
  /** The chain blocks after the start, in order. */
  readonly blocks: { readonly height: number; readonly changes: Readonly<Record<string, BlockChanges>> }[] = [];
  readonly #initial = new Map<string, Items>();
  /** Items of each name at the last block. */
  readonly #counts = new Map<string, number>();
  readonly #random: { next(): number; int(min: number, max: number): number };
  /** Source reads, for the tests that count them. */
  readonly reads: { readonly name: string; readonly height: number; readonly first: number; readonly end: number }[] = [];

  /** A chain from `stream`, its names at `start` with their initial items (drawn, or the ones given). */
  constructor(stream: string, specs: readonly NameSpec[], start: number, initial?: ReadonlyMap<string, Items>) {
    const digest = createHash("sha256").update(stream).digest();
    this.#random = seeded(digest.readUInt32LE(0));
    this.stream = stream;
    this.start = start;
    this.specs = new Map(specs.map((s) => [s.name, s]));
    const made = new Map<string, number>();
    for (const spec of specs) {
      const count = spec.sameAs === undefined ? spec.initial : made.get(spec.sameAs)!;
      made.set(spec.name, count);
      const items = initial?.get(spec.name) ?? Array.from({ length: count }, (_, i) => this.#item(spec, start, i));
      this.#initial.set(spec.name, [...items]);
      this.#counts.set(spec.name, items.length);
    }
  }

  /** The stream the chain was drawn from. */
  readonly stream: string;

  /**
   * The chain as data: its profile, its stream, its start, each name's initial items and every chain block's changes,
   * bytes in base64. Pull requests that follow tables at past heights replay it.
   */
  toJson(profile: Profile): unknown {
    const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
    return {
      about: "A test chain of the table follower: each name's items at the start, then each chain block's changes by name (records and leaves appended, rewrites in place; a nullifier's record appended at its entry's position), bytes in base64. Drawn from the named stream by test/private-sync/tables/follow/chain.ts.",
      profile,
      stream: this.stream,
      start: this.start,
      names: [...this.specs.values()].map((spec) => ({ ...spec, initial: this.#initial.get(spec.name)!.map(b64) })),
      blocks: this.blocks.map((block) => ({
        height: block.height,
        changes: Object.fromEntries(
          Object.entries(block.changes).map(([name, c]) => [
            name,
            {
              ...(c.appended === undefined ? {} : { appended: c.appended.map(b64) }),
              ...(c.rewritten === undefined ? {} : { rewritten: c.rewritten.map((r) => ({ key: r.key, offset: r.offset, bytes: b64(r.bytes) })) }),
            },
          ]),
        ),
      })),
    };
  }

  /** A chain from its data (`toJson`). */
  static fromJson(json: any): TestChain {
    const bytes = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "base64"));
    const specs: NameSpec[] = json.names.map(({ initial: _initial, ...spec }: any) => spec);
    const initial = new Map<string, Items>(json.names.map((n: any) => [n.name, n.initial.map(bytes)]));
    const chain = new TestChain(json.stream, specs, json.start, initial);
    for (const block of json.blocks) {
      const changes: Record<string, BlockChanges> = {};
      for (const [name, c] of Object.entries<any>(block.changes)) {
        changes[name] = {
          ...(c.appended === undefined ? {} : { appended: c.appended.map(bytes) }),
          ...(c.rewritten === undefined ? {} : { rewritten: c.rewritten.map((r: any) => ({ key: r.key, offset: r.offset, bytes: bytes(r.bytes) })) }),
        };
      }
      if (chain.push(changes) !== block.height) throw new RangeError(`the chain's block ${block.height} is not the next height`);
    }
    return chain;
  }

  #byte = (): number => this.#random.int(0, 255);

  #item(spec: NameSpec, height: number, index: number): Uint8Array {
    if (spec.nullifiers === true) {
      if (spec.recordBytes !== NULLIFIER_RECORD.bytes) throw new RangeError(`a nullifier record is ${NULLIFIER_RECORD.bytes} bytes, not ${spec.recordBytes}`);
      return nullifierRecord(Uint8Array.from({ length: NULLIFIER_BYTES }, this.#byte), height, index);
    }
    const length = spec.layout === "groups" ? 32 : spec.recordBytes;
    return Uint8Array.from({ length }, this.#byte);
  }

  /** The height of the last block, or the start. */
  get height(): number {
    return this.blocks.at(-1)?.height ?? this.start;
  }

  /** Adds a chain block of these changes (names absent changed nothing). */
  push(changes: Readonly<Record<string, BlockChanges>>): number {
    const height = this.height + 1;
    this.blocks.push({ height, changes });
    for (const [name, c] of Object.entries(changes)) {
      this.#counts.set(name, this.#counts.get(name)! + (c.appended ?? []).length);
    }
    return height;
  }

  /** Draws `count` chain blocks from the specs. */
  grow(count: number): this {
    for (let n = 0; n < count; n++) {
      const height = this.height + 1;
      const changes: Record<string, BlockChanges> = {};
      const appended = new Map<string, number>();
      for (const spec of this.specs.values()) {
        const held = this.#counts.get(spec.name)!;
        const k = spec.sameAs === undefined ? this.#random.int(spec.appended[0], spec.appended[1]) : appended.get(spec.sameAs)!;
        appended.set(spec.name, k);
        const items = Array.from({ length: k }, (_, i) => this.#item(spec, height, held + i));
        const rewritten: Rewrite[] = [];
        if (spec.rewrites !== undefined && held + k > 0) {
          const r = this.#random.int(spec.rewrites.count[0], spec.rewrites.count[1]);
          for (let i = 0; i < r; i++) {
            const key = this.#random.int(0, held + k - 1);
            rewritten.push({ key, offset: spec.rewrites.offset, bytes: Uint8Array.from({ length: spec.rewrites.length }, this.#byte) });
          }
        }
        changes[spec.name] = { appended: items, ...(rewritten.length > 0 ? { rewritten } : {}) };
      }
      this.blocks.push({ height, changes });
      for (const [name, k] of appended) this.#counts.set(name, this.#counts.get(name)! + k);
    }
    return this;
  }

  /** The changes of the chain block at `height`. */
  changesAt(height: number): Readonly<Record<string, BlockChanges>> {
    const block = this.blocks.find((b) => b.height === height);
    if (block === undefined) throw new RangeError(`no chain block ${height}`);
    return block.changes;
  }

  /** Items computed, by name and height: a later height is replayed from the nearest one below it. */
  readonly #cache = new Map<string, Map<number, Items>>();

  /** The items of `name` at `height`: records or leaves as they were then. */
  items(name: string, height: number): Items {
    const spec = this.specs.get(name);
    if (spec === undefined) throw new RangeError(`no name ${name}`);
    if (height < this.start || height > this.height) throw new RangeError(`no height ${height} in [${this.start}, ${this.height}]`);
    const cached = this.#cache.get(name) ?? this.#cache.set(name, new Map()).get(name)!;
    const hit = cached.get(height);
    if (hit !== undefined) return [...hit];
    let from = this.start;
    for (const h of cached.keys()) if (h <= height && h > from) from = h;
    const items: Items = [...(cached.get(from) ?? this.#initial.get(name)!)];
    for (const block of this.blocks) {
      if (block.height <= from) continue;
      if (block.height > height) break;
      const c = block.changes[name];
      if (c === undefined) continue;
      items.push(...(c.appended ?? []));
      for (const r of c.rewritten ?? []) {
        const changed = items[r.key]!.slice();
        changed.set(r.bytes, r.offset);
        items[r.key] = changed;
      }
    }
    cached.set(height, items);
    return [...items];
  }

  /** The items of `name` at `height`. */
  count(name: string, height: number): number {
    return this.items(name, height).length;
  }

  /** The records of `name` as a source: pieces of `piece` items. */
  source(name: string, piece = 97): RecordSource {
    return {
      count: (height) => this.count(name, height),
      read: (height, first, end) => {
        this.reads.push({ name, height, first, end });
        const items = this.items(name, height).slice(first, end);
        const pieces: SourcePiece[] = [];
        for (let at = 0; at < items.length; at += piece) pieces.push(items.slice(at, at + piece));
        return pieces;
      },
    };
  }
}
