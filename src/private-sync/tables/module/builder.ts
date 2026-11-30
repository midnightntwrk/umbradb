/**
 * What a submodule of a sync module gives it: a builder the sync module calls, never points of its own that publish.
 * A submodule is a module that requires its sync module's registry (`./registry.ts`) and registers a builder from its
 * own `on-start-api`; the sync module then calls the builder from its own work, in registration order.
 *
 * **Where a builder runs, and what it reads with.** A sync module's after-commit callback only tells it the committed
 * height and returns; the sync module works behind it, one height at a time. For a start, and for each height, it opens
 * one read of the database ({@link ReadSource}, the core's `db` item matched by shape) and calls every started builder
 * inside it, so the read a builder is given is live until the call it was given to settles. A builder keeps no read:
 * one kept and used later fails. Inside `start` and `block`, it reads with the read it is given, never through
 * `reads` (on PGlite a read opened inside another is refused). A {@link RecordSource} of the tables reads through
 * {@link BuilderStart.reads}, each read short: the tables are built and prepared after the module's read ended, and a
 * background rebuild reads outside every block.
 *
 * **Given again.** A height whose publication failed after the builders wrote their files is given again: `block`
 * writes nothing to a file that holds the height already and returns the same changes, fields and message, so they
 * are computed from the stored rows, never from what the files hold. `start` may be called again after `close` (the
 * sync module starting again in the same process).
 *
 * Imports nothing of UmbraDB: the core's read handle and `db` item are matched by shape.
 */

import type { PublicFile } from "../files/index.js";
import type { BlockChanges, RecordSource } from "../follow/index.js";
import type { SyncModule } from "../manifest.js";

/** A read of the database at one committed height: the core's read handle, matched by shape. */
export interface RowRead {
  /** The committed height the read sees; null before the first block commits. */
  readonly height: bigint | null;
  /** Runs one statement and returns its rows. */
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
}

/** Opens reads outside the core's callbacks: the core's `db` item, matched by shape. */
export interface ReadSource {
  /** One read at the latest committed height, live while `body` runs. */
  read<T>(body: (read: RowRead) => Promise<T>): Promise<T>;
}

/** The fields of a name only its submodule knows at a height. */
export interface NameFields {
  /** Entries of a file whose entries vary in size (the Dust spend file); the others' follow from the file's size. */
  readonly entries?: number;
  /** The Dust `paths`: the Dust commitment tree's size. */
  readonly leaves?: number;
  /** A group table: the tree's root, 64 lower-case hex digits. */
  readonly root?: string;
  /** A group table: the root of the group still filling. */
  readonly openRoot?: string;
}

/** What a builder's start is given. */
export interface BuilderStart {
  readonly module: SyncModule;
  /** The height the sync module starts at: every file is brought to it. */
  readonly height: number;
  /**
   * The first block of the files: the genesis (0) for `mod-shielded`, the first block of the ledger era served for
   * `mod-dust`. A file holds what the blocks from it gave (positions and indexes counted from it); no row of an
   * earlier height belongs to it, and an entry count before block `first` is 0.
   */
  readonly first: number;
  /** The chain's genesis hash, 64 lower-case hex digits. */
  readonly genesis: string;
  /** A read at a committed height at or above `height`, live until `start` settles: select rows by height. */
  readonly read: RowRead;
  /** Reads opened later, outside the sync module's steps: what the record sources read through. */
  readonly reads: ReadSource;
  /**
   * The submodule's own folder for its public files, inside the sync module's (for `mod-dust`, inside the ledger era's:
   * a new era gives a new folder, and no file is emptied under the builder).
   */
  readonly folder: string;
  /** How many published heights a public file keeps the state of. */
  readonly windowHeights: number;
}

/** What a builder's start gives back. */
export interface BuilderStarted {
  /**
   * Per name whose file part it gives: the file, open, with a state at the start's height (blocks after the file's
   * record given again, those that add nothing too). The sync module serves it; the builder closes it.
   */
  readonly files: Readonly<Record<string, PublicFile>>;
  /** Per name whose table part it gives: the source of the table's records. */
  readonly sources?: Readonly<Record<string, RecordSource>>;
  /** Per name it gives: the fields only it knows at the start's height. */
  readonly fields?: Readonly<Record<string, NameFields>>;
  /**
   * For a name it gives that is a column of the date map: the entries of its file before block `height`, from the
   * stored rows. The sync module asks for the first block of each day only.
   */
  entriesBefore?(name: string, height: number, read: RowRead): Promise<number>;
}

/** What a builder is given for one block. */
export interface BuilderBlock {
  readonly height: number;
  /** A read at a committed height at or above `height`, live until `block` settles: select rows by height. */
  readonly read: RowRead;
}

/** What one block gave a submodule's names. */
export interface BuilderBlockResult {
  /** Per name whose table part it gives: the block's changes, for the tables (a name absent changed nothing). */
  readonly changes?: Readonly<Record<string, BlockChanges>>;
  /** Per name it gives: the fields only it knows at the height. */
  readonly fields?: Readonly<Record<string, NameFields>>;
  /**
   * Per name whose file a wallet keeps current from the `generations` topic: the bytes this block adds to the
   * message, in the form the file's document gives (empty when the block added nothing). Give the same names at every
   * height.
   */
  readonly message?: Readonly<Record<string, Uint8Array>>;
}

/** The functions a submodule registers: the sync module calls them, in registration order. */
export interface SubmoduleBuilder {
  /** Opens the submodule's files at the start's height and gives what the sync module serves and builds from. */
  start(start: BuilderStart): Promise<BuilderStarted>;
  /**
   * Block `height`, after the start and every block before it: writes its files to `height` (nothing to a file that
   * holds it already) and gives what the block changed. A throw drops the submodule and the names that depend on it.
   */
  block(block: BuilderBlock): Promise<BuilderBlockResult>;
  /** Closes its files. Called once a start is ended: the sync module closing, dropping the submodule, or starting again. */
  close(): Promise<void>;
}
