import { createHash } from "node:crypto";

import { AppendOnlyFile, type FileIo, type PublicFile } from "../../../../src/private-sync/tables/files/index.js";
import type { BlockChanges, RecordSource } from "../../../../src/private-sync/tables/follow/index.js";
import { nullifierEntry, nullifierRecord, type Profile } from "../../../../src/private-sync/tables/index.js";
import type {
  BlockFacts,
  BuilderBlock,
  BuilderBlockResult,
  BuilderStart,
  BuilderStarted,
  ChainFacts,
  NamePart,
  ReadSource,
  RowRead,
  SubmoduleBuilder,
  SubmoduleRegistration,
} from "../../../../src/private-sync/tables/module/index.js";
import { SMALL } from "../follow/chain.js";

/**
 * A shielded chain for the sync module's tests, drawn from a named stream: per height, 0 to 3 shielded outputs and 0
 * to 2 nullifiers (none at genesis), each output's 36-byte file entry, 98-byte record and 32-byte leaf, each nullifier's
 * 32 bytes. A test submodule reads it as a real one reads the stored rows: by height, whatever the height committed.
 * It is no ledger's data: its "roots" are hashes of the leaves, not the ledger's tree.
 */

const sha = (...parts: (string | number)[]): Buffer => createHash("sha256").update(parts.join("/")).digest();

/** `length` bytes drawn from `label`. */
function drawn(label: string, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let at = 0, i = 0; at < length; i++) {
    const block = sha(label, i);
    out.set(block.subarray(0, Math.min(32, length - at)), at);
    at += 32;
  }
  return out;
}

const concat = (parts: readonly Uint8Array[]): Uint8Array => Buffer.concat(parts);

/** The test chain's model (see the module comment). */
export class ChainModel {
  readonly stream: string;
  /** Outputs before each height: `outputsBefore[h]`. */
  readonly #outputsBefore: number[] = [0];
  readonly #nullifiersBefore: number[] = [0];

  constructor(stream: string) {
    this.stream = stream;
  }

  /** The genesis hash: block 0's in {@link ChainModel.chain}. */
  get genesis(): string {
    return sha(this.stream, "block", 0).toString("hex");
  }

  #grow(height: number): void {
    for (let h = this.#outputsBefore.length; h <= height + 1; h++) {
      const at = sha(this.stream, "height", h - 1);
      const outputs = h - 1 === 0 ? 0 : at[0]! % 4;
      const nullifiers = h - 1 === 0 ? 0 : at[1]! % 3;
      this.#outputsBefore.push(this.#outputsBefore[h - 1]! + outputs);
      this.#nullifiersBefore.push(this.#nullifiersBefore[h - 1]! + nullifiers);
    }
  }

  /** Outputs before block `height`: the first tree position of that block. */
  outputsBefore(height: number): number {
    this.#grow(height);
    return this.#outputsBefore[height]!;
  }

  nullifiersBefore(height: number): number {
    this.#grow(height);
    return this.#nullifiersBefore[height]!;
  }

  /** The tree positions of block `height`'s outputs, [first, end). */
  outputs(height: number): readonly [number, number] {
    return [this.outputsBefore(height), this.outputsBefore(height + 1)];
  }

  nullifiers(height: number): readonly [number, number] {
    return [this.nullifiersBefore(height), this.nullifiersBefore(height + 1)];
  }

  commitmentEntry = (p: number): Uint8Array => drawn(`${this.stream}/entry/${p}`, 36);
  commitmentRecord = (p: number): Uint8Array => drawn(`${this.stream}/record/${p}`, 98);
  leaf = (p: number): Uint8Array => drawn(`${this.stream}/leaf/${p}`, 32);
  nullifier = (i: number): Uint8Array => drawn(`${this.stream}/nullifier/${i}`, 32);

  /** The height of the block holding nullifier `i`. */
  nullifierHeight(i: number): number {
    let h = 1;
    while (this.nullifiersBefore(h + 1) <= i) h++;
    return h;
  }

  nullifierRecordOf(i: number): Uint8Array {
    const height = this.nullifierHeight(i);
    return nullifierRecord(this.nullifier(i), height, i - this.nullifiersBefore(height));
  }

  /** A group's root in this model: the hash of its leaves, as hex. */
  groupRoot(group: number, end = (group + 1) * 256): Buffer {
    const leaves = [];
    for (let p = group * 256; p < Math.min(end, (group + 1) * 256); p++) leaves.push(this.leaf(p));
    return createHash("sha256").update(concat(leaves)).digest();
  }

  /** The `root` and `openRoot` of the tree of `size` leaves, in this model. */
  roots(size: number): { readonly root: string; readonly openRoot: string } {
    const open = Math.floor(size / 256);
    return {
      root: createHash("sha256").update(`${this.stream}/root/${size}`).digest("hex"),
      openRoot: this.groupRoot(open, size).toString("hex"),
    };
  }

  /** The bytes of `name`'s file at `height`, as the test submodule writes it. */
  fileBytes(name: "commitments" | "nullifiers" | "paths", height: number): Uint8Array {
    if (name === "commitments") return concat(range(0, this.outputsBefore(height + 1)).map(this.commitmentEntry));
    if (name === "nullifiers") return concat(range(0, this.nullifiersBefore(height + 1)).map((i) => nullifierEntry(this.nullifier(i))));
    return concat(range(0, Math.floor(this.outputsBefore(height + 1) / 256)).map((g) => this.groupRoot(g)));
  }

  /** The chain's facts: block h's hash, its time (an hour a block from 2026-01-01, so a day is 24 blocks), `globalTtl`. */
  chain(options: { readonly secondsPerBlock?: number; readonly start?: number } = {}): ChainFacts {
    const step = options.secondsPerBlock ?? 3600;
    const start = options.start ?? Date.UTC(2026, 0, 1) / 1000;
    return {
      block: async (height: number): Promise<BlockFacts> => ({ hash: sha(this.stream, "block", height).toString("hex"), time: start + height * step }),
      globalTtl: async () => 1_209_600,
    };
  }
}

const range = (first: number, end: number): number[] => Array.from({ length: Math.max(0, end - first) }, (_, i) => first + i);

/** Reads that the model's submodules do not use: a read at no height. */
export const NO_READS: ReadSource = Object.freeze({
  read: async <T>(body: (read: RowRead) => Promise<T>): Promise<T> => body(Object.freeze({ height: null, query: async () => [] })),
});

/** The names a test submodule may give. */
export type ModelName = "commitments" | "nullifiers" | "paths";

/** How a test submodule behaves. */
export interface ModelSubmoduleOptions {
  readonly id: string;
  /** Per name, the parts it gives. */
  readonly names: Partial<Record<ModelName, readonly NamePart[]>>;
  /** Its start throws. */
  readonly failStart?: boolean;
  /** Its `block` throws at this height. */
  readonly failAt?: number;
  /** Called at each `block`, before it writes. */
  readonly onBlock?: (height: number) => void | Promise<void>;
  /** The file operations of its public files; Node.js's by default. */
  readonly io?: FileIo;
}

/** A test submodule over the model: its files written as a real one would write them, its records from the model. */
export class ModelSubmodule implements SubmoduleBuilder {
  readonly model: ChainModel;
  readonly options: ModelSubmoduleOptions;
  files: Record<string, AppendOnlyFile> = {};
  starts = 0;
  blocks: number[] = [];
  closed = 0;

  constructor(model: ChainModel, options: ModelSubmoduleOptions) {
    this.model = model;
    this.options = options;
  }

  get registration(): SubmoduleRegistration {
    return { id: this.options.id, names: this.options.names as Record<string, readonly NamePart[]>, builder: this };
  }

  #gives(name: ModelName, part: NamePart): boolean {
    return this.options.names[name]?.includes(part) === true;
  }

  /** The bytes block `height` adds to `name`'s file. */
  #added(name: ModelName, height: number): Uint8Array {
    const m = this.model;
    if (name === "commitments") return concat(range(...m.outputs(height)).map(m.commitmentEntry));
    if (name === "nullifiers") return concat(range(...m.nullifiers(height)).map((i) => nullifierEntry(m.nullifier(i))));
    const [first, end] = m.outputs(height);
    return concat(range(Math.floor(first / 256), Math.floor(end / 256)).map((g) => m.groupRoot(g)));
  }

  /** The bytes of heights (from, to] added to `name`'s file. */
  #addedBetween(name: ModelName, from: number, to: number): Uint8Array {
    return concat(range(from + 1, to + 1).map((h) => this.#added(name, h)));
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    this.starts++;
    if (this.options.failStart === true) throw new Error(`${this.options.id} fails its start on purpose`);
    const files: Record<string, PublicFile> = {};
    const sources: Record<string, RecordSource> = {};
    const fields: Record<string, { root?: string; openRoot?: string }> = {};
    for (const name of Object.keys(this.options.names) as ModelName[]) {
      if (this.#gives(name, "file")) {
        const file = await AppendOnlyFile.open(start.folder, name, { windowHeights: start.windowHeights, ...(this.options.io === undefined ? {} : { io: this.options.io }) });
        // The blocks after the file's record, written at the start's height: a start serves no earlier height.
        const from = file.height ?? -1;
        if (from < start.height) await file.append(start.height, this.#addedBetween(name, from, start.height));
        this.files[name] = file;
        files[name] = file;
      }
      if (this.#gives(name, "table")) sources[name] = this.source(name);
      if (name === "paths") fields.paths = this.model.roots(this.model.outputsBefore(start.height + 1));
    }
    return {
      files,
      sources,
      fields,
      entriesBefore: async (name: string, height: number): Promise<number> =>
        name === "commitments" ? this.model.outputsBefore(height) : this.model.nullifiersBefore(height),
    };
  }

  /** The records of `name`'s table, as the stored rows give them at a height. */
  source(name: ModelName): RecordSource {
    const m = this.model;
    const item = name === "commitments" ? m.commitmentRecord : name === "nullifiers" ? (i: number) => m.nullifierRecordOf(i) : m.leaf;
    const count = (height: number): number => (name === "nullifiers" ? m.nullifiersBefore(height + 1) : m.outputsBefore(height + 1));
    return {
      count,
      read: (height: number, first: number, end: number) => {
        const last = Math.min(end, count(height));
        return [range(first, last).map(item)];
      },
    };
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    const { height } = block;
    this.blocks.push(height);
    await this.options.onBlock?.(height);
    if (this.options.failAt === height) throw new Error(`${this.options.id} fails at block ${height} on purpose`);
    const m = this.model;
    const changes: Record<string, BlockChanges> = {};
    const message: Record<string, Uint8Array> = {};
    const fields: Record<string, { root: string; openRoot: string }> = {};
    for (const name of Object.keys(this.options.names) as ModelName[]) {
      const added = this.#added(name, height);
      if (this.#gives(name, "file")) {
        const file = this.files[name]!;
        if (file.height === undefined || file.height < height) await file.append(height, added);
        if (name !== "paths") message[name] = added;
      }
      if (this.#gives(name, "table")) {
        const [first, end] = name === "nullifiers" ? m.nullifiers(height) : m.outputs(height);
        const item = name === "commitments" ? m.commitmentRecord : name === "nullifiers" ? (i: number) => m.nullifierRecordOf(i) : m.leaf;
        changes[name] = { appended: range(first, end).map(item) };
      }
      if (name === "paths") fields.paths = m.roots(m.outputsBefore(height + 1));
    }
    return { changes, message, fields };
  }

  async close(): Promise<void> {
    this.closed++;
    const files = Object.values(this.files);
    this.files = {};
    for (const file of files) await file.close();
  }
}

/** Every shielded name in one submodule: both parts of `commitments`, `nullifiers` and `paths`. */
export const ALL_NAMES: ModelSubmoduleOptions["names"] = { commitments: ["file", "table"], nullifiers: ["file", "table"], paths: ["file", "table"] };

/** Chunks small enough for the test profile. */
export const TEST_CHUNKS: Readonly<Record<string, number>> = Object.freeze({ commitments: 2000, nullifiers: 2000, paths: 8 });

/** The test profile. */
export const TEST_PROFILE: Profile = SMALL;
