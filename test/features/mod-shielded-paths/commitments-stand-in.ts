import { commitmentsOf, type ZswapRows } from "../../../src/features/mod-shielded-paths/rows.js";
import { AppendOnlyFile } from "../../../src/private-sync/tables/files/index.js";
import type { RecordSource, SourcePiece } from "../../../src/private-sync/tables/follow/index.js";
import type {
  BuilderBlock,
  BuilderBlockResult,
  BuilderStart,
  BuilderStarted,
  RowRead,
  SubmoduleBuilder,
  SubmoduleRegistration,
} from "../../../src/private-sync/tables/module/index.js";

/**
 * A stand-in for both parts of `commitments` (the file of pull request 23's submodule, the table of pull request 24's),
 * read from the same rows as `mod-shielded-paths`, so that `paths`, whose tree size is `commitments.entries`, can be
 * published in the tests: entry p of its file is the commitment at position p and 4 zero bytes (36 bytes), record p of
 * its table the commitment's first 16 bytes and zeros (98 bytes). Neither is the real format; only the counts matter
 * to `paths`.
 */

export const ENTRY_BYTES = 36;
export const RECORD_BYTES = 98;

export const entryOf = (commitment: Uint8Array): Uint8Array => {
  const out = new Uint8Array(ENTRY_BYTES);
  out.set(commitment);
  return out;
};

export const recordOf = (commitment: Uint8Array): Uint8Array => {
  const out = new Uint8Array(RECORD_BYTES);
  out.set(commitment.subarray(0, 16));
  return out;
};

export class CommitmentsStandIn implements SubmoduleBuilder {
  readonly rows: ZswapRows;
  readonly id: string;
  file: AppendOnlyFile | undefined;
  /** Fails its block at this height. */
  failAt: number | undefined;

  constructor(rows: ZswapRows, id = "test-commitments") {
    this.rows = rows;
    this.id = id;
  }

  get registration(): SubmoduleRegistration {
    return { id: this.id, names: { commitments: ["file", "table"] }, builder: this };
  }

  async #entriesBefore(read: RowRead, height: number): Promise<number> {
    return height === 0 ? 0 : (await this.rows.tree(read, height - 1)).size;
  }

  async start(start: BuilderStart): Promise<BuilderStarted> {
    const file = await AppendOnlyFile.open(start.folder, "commitments", { windowHeights: start.windowHeights });
    const held = file.size / ENTRY_BYTES;
    const size = (await this.rows.tree(start.read, start.height)).size;
    const { commitments } = await commitmentsOf(this.rows, start.read, { first: held, end: size, height: start.height });
    if (file.height === undefined || file.height < start.height) await file.append(start.height, concat(commitments.map(entryOf)));
    this.file = file;
    const rows = this.rows;
    const reads = start.reads;
    const source: RecordSource = {
      count: (height) => reads.read(async (read) => (await rows.tree(read, height)).size),
      read: (height, first, end): AsyncIterable<SourcePiece> => ({
        async *[Symbol.asyncIterator]() {
          if (end > first) yield (await reads.read((read) => commitmentsOf(rows, read, { first, end, height }))).commitments.map(recordOf);
        },
      }),
    };
    return {
      files: { commitments: file },
      sources: { commitments: source },
      entriesBefore: (_name, height, read) => this.#entriesBefore(read, height),
    };
  }

  async block(block: BuilderBlock): Promise<BuilderBlockResult> {
    if (this.failAt === block.height) throw new Error(`${this.id} fails at block ${block.height} on purpose`);
    const outputs = await this.rows.outputs(block.read, block.height, block.height);
    const bytes = concat(outputs.map((o) => entryOf(o.commitment)));
    const file = this.file!;
    if (file.height === undefined || file.height < block.height) await file.append(block.height, bytes);
    return { changes: { commitments: { appended: outputs.map((o) => recordOf(o.commitment)) } }, message: { commitments: bytes } };
  }

  async close(): Promise<void> {
    const file = this.file;
    this.file = undefined;
    await file?.close();
  }
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
