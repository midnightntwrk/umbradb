/**
 * The shapes of `mod-unshielded`'s two routes and of its topic's message, as zod schemas. The core checks every input
 * and writes every output and message with them, and the TypeScript types come from the same schemas.
 *
 * - **Bytes** are text on both sides, `0x` and lowercase hex: an address, an intent hash and a token type are 32 bytes
 *   ({@link bytes32}).
 * - **Integers beyond 2^53** (a value, a height) are a `bigint` to the handler and digits in a string to a client
 *   (`uintText`). An output number and a transaction's index are JSON numbers.
 */

import { z } from "zod";
import { hashHex } from "../../config/core-settings.js";
import { uintText } from "../../helpers/bigint-text.js";

/** A page of outputs: `DEFAULT_LIMIT` unless the request's `limit` says, and never more than `MAX_LIMIT`. */
export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1_000;
/** The most changes one message of the topic carries; an address with more in a block gets a message without rows. */
export const MAX_MESSAGE_CHANGES = 256;
/** The most addresses one subscription's filter names. */
export const MAX_FILTER_ADDRESSES = 256;

/** 32 bytes: `0x` and 64 lowercase hex digits. */
export const bytes32 = () => hashHex().describe("32 bytes as 0x-prefixed lowercase hex");
/** A block height. */
const height = () => uintText(64);
/** A value of an unshielded output: a `u128`. */
const value = () => uintText(128);
const count = () => z.int().min(0);
const cursor = () => z.string().regex(/^[A-Za-z0-9_-]{1,2048}$/, { error: "expected a cursor this route gave" });
const limit = () => z.int().min(1).max(MAX_LIMIT);

/** `getOutputs`' input: the address, and a page's `limit` and `cursor`. */
export const OutputsRequest = z.strictObject({
  address: bytes32().describe("the owner address: 32 bytes as 0x-prefixed lowercase hex"),
  limit: limit().optional(),
  cursor: cursor().optional(),
});
export type OutputsRequest = z.output<typeof OutputsRequest>;

/** `getChanges`' input: the address, the height the wallet is synced to, and a page's `limit` and `cursor`. */
export const ChangesRequest = z.strictObject({
  address: bytes32().describe("the owner address: 32 bytes as 0x-prefixed lowercase hex"),
  since: height().describe("the height the wallet holds the address's outputs at"),
  limit: limit().optional(),
  cursor: cursor().optional(),
});
export type ChangesRequest = z.output<typeof ChangesRequest>;

/**
 * One output, as both routes give it. A wallet keeps one copy per `intentHash` and `outputNo` and replaces it with the
 * row a later answer gives. `spentHeight` and `spentTxIndex` are null while the output is unspent at the answer's
 * height.
 */
export const Output = z.strictObject({
  intentHash: bytes32(),
  outputNo: count(),
  tokenType: bytes32(),
  value: value(),
  /** The block that created it, and the transaction's index in that block. */
  height: height(),
  txIndex: count(),
  /** That block's time, RFC 3339 in UTC, with milliseconds when it has any. */
  blockTime: z.string(),
  spentHeight: height().nullable(),
  spentTxIndex: count().nullable(),
});
export type Output = z.output<typeof Output>;

/**
 * Both routes' output: the committed height and block hash the rows were read at, the rows, and the cursor of the
 * next page (null on the last). Every page of one pass states the first page's height. A pass of `getChanges` gives
 * an output created and spent above `since` twice, the same row both times (`./handlers.ts`).
 */
export const OutputsResponse = z.strictObject({
  height: height(),
  hash: bytes32(),
  outputs: z.array(Output),
  nextCursor: z.string().nullable(),
});
export type OutputsResponse = z.output<typeof OutputsResponse>;

/** A place in creation order: the height, the transaction's index, the output's number among those it created. */
const CreatedKey = z.tuple([height(), count(), count()]);
/** A place among the spent outputs: where it was spent (height, transaction), then its place in creation order. */
const SpentKey = z.tuple([height(), count(), height(), count(), count()]);

/**
 * A `getOutputs` cursor, as JSON inside the opaque base64url text `nextCursor` gives: the address it pages (`a`), the
 * height the pass reads at (`h`) and the last place it gave (`k`).
 */
export const OutputsCursor = z.strictObject({ a: bytes32(), h: height(), k: CreatedKey });
export type OutputsCursor = z.output<typeof OutputsCursor>;

/**
 * A `getChanges` cursor: the address (`a`), the request's `since` (`s`), the height the pass reads at (`h`), and
 * where it is: after the place `k` among the outputs created after `since` (`p` `created`), or among those spent
 * after it (`p` `spent`; `k` null at their start). Neither route takes the other's cursor.
 */
export const ChangesCursor = z.union([
  z.strictObject({ a: bytes32(), s: height(), h: height(), p: z.literal("created"), k: CreatedKey }),
  z.strictObject({ a: bytes32(), s: height(), h: height(), p: z.literal("spent"), k: SpentKey.nullable() }),
]);
export type ChangesCursor = z.output<typeof ChangesCursor>;

/** An output a block created or spent, as the topic's message gives it, with the transaction that did. */
export const ChangeRow = z.strictObject({
  intentHash: bytes32(),
  outputNo: count(),
  tokenType: bytes32(),
  value: value(),
  txIndex: count(),
});
export type ChangeRow = z.output<typeof ChangeRow>;

/**
 * The topic's message: one address's changes of one block, in the ledger's order. `incompleteResponse` is in the
 * message, and `true`, only when the block has more than {@link MAX_MESSAGE_CHANGES} changes of the address: the
 * message then carries no row, and the
 * subscriber reads `getChanges` for the frame's height.
 */
export const ChangesMessage = z.strictObject({
  address: bytes32(),
  incompleteResponse: z.literal(true).optional(),
  spent: z.array(ChangeRow),
  created: z.array(ChangeRow),
});
export type ChangesMessage = z.output<typeof ChangesMessage>;
