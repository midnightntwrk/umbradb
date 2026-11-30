import { createHash } from "node:crypto";

/**
 * Dust spends drawn from a named stream, shaped as the real ones (the 144 Preprod spends of the spend file's vector):
 * declared times a few seconds apart, sometimes earlier than the spend before; positions rising, with gaps where first
 * coins take positions of the same tree; about two fees in five from a short list of fees that repeat, the others
 * unique. Each spend has a 32-byte nullifier whose first 4 bytes are its entry's prefix. Imports nothing but Node's
 * `crypto`, so a script can run it as it is.
 */

/** A generated spend: the stored values the spend file's entry is made of. */
export interface GeneratedSpend {
  /** 32 bytes, as `core_dust_spends.spends.nullifier` stores it. */
  readonly nullifier: Uint8Array;
  readonly declaredTime: number;
  readonly fee: bigint;
  readonly position: number;
}

/** Fees that repeat, as real spends repeat a few fees. */
const COMMON_FEES: readonly bigint[] = Object.freeze([602_664_300n, 99_204_000n, 820_391_825_458_659n, 1n, 543_147_638_308_569n, 4_096_000_000n]);

/** 32 bytes drawn from `label`. */
export function drawn32(label: string): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(label).digest());
}

/** Where a stream of spends starts. */
export interface SpendStreamStart {
  /** The first spend's declared time, seconds since 1970. */
  readonly time?: number;
  /** The first spend's position. */
  readonly position?: number;
}

/** `count` spends drawn from `stream` (see the module comment). The same stream and start give the same spends. */
export function generatedSpends(stream: string, count: number, start: SpendStreamStart = {}): GeneratedSpend[] {
  const out: GeneratedSpend[] = [];
  let time = start.time ?? 1_794_000_000;
  let position = start.position ?? 0;
  for (let i = 0; i < count; i++) {
    const draw = drawn32(`${stream}/${i}`);
    const view = new DataView(draw.buffer);
    if (i > 0) {
      time += (draw[0]! % 36) - 5;
      position += 1 + (draw[1]! % 10 === 0 ? draw[2]! % 50 : 0);
    }
    const fee = draw[3]! % 5 < 2 ? COMMON_FEES[draw[4]! % COMMON_FEES.length]! : 100_000_000_000_000n + view.getBigUint64(8, true) % 900_000_000_000_000n;
    out.push(Object.freeze({ nullifier: drawn32(`${stream}/nullifier/${i}`), declaredTime: time, fee, position }));
  }
  return out;
}
