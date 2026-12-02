/**
 * Byte ranges as RFC 9110 §14 writes them (`0-499`, `500-`, `-500`, comma-separated), shared by the `Range` header and
 * a binary route's `range` parameter, so both mean the same; and the preconditions of a binary route (§13.1): `If-Match`
 * (header or parameter), `If-None-Match` and `If-Range` (headers only).
 */

/** One range-spec: `first`-`last` inclusive (`last` open when undefined), or the last `suffix` bytes. */
export type ByteRangeSpec = { readonly first: number; readonly last?: number } | { readonly suffix: number };

/** What a request's ranges come to against a file's size; `end` is exclusive. */
export type ResolvedRange =
  | { readonly kind: "whole" }
  | { readonly kind: "part"; readonly start: number; readonly end: number }
  | { readonly kind: "unsatisfiable" };

const DIGITS = /^[0-9]+$/;
const SPEC = /^([0-9]*)-([0-9]*)$/;
/** The unit and its `=`; optional where `unit` is. */
const UNIT = /^bytes[ \t]*=/i;

/**
 * The range-specs of `text`, or undefined when it is none (or names another unit). The parameter may leave out the
 * `bytes=` the header requires.
 */
export function parseByteRanges(text: string, unit: "required" | "optional"): ByteRangeSpec[] | undefined {
  const prefix = UNIT.exec(text);
  if (prefix === null && unit === "required") return undefined;
  const set = prefix === null ? text : text.slice(prefix[0].length);
  // A list's empty elements are allowed (RFC 9110 §5.6.1).
  const elements = set.split(",").map((element) => element.trim()).filter((element) => element !== "");
  if (elements.length === 0) return undefined;
  const specs: ByteRangeSpec[] = [];
  for (const element of elements) {
    const match = SPEC.exec(element);
    if (match === null) return undefined;
    const [, first = "", last = ""] = match;
    if (first === "") {
      if (!DIGITS.test(last)) return undefined;
      specs.push({ suffix: Number(last) });
    } else if (last === "") {
      specs.push({ first: Number(first) });
    } else {
      // Past 2^53 the numbers round, but only against sizes far below that.
      if (Number(last) < Number(first)) return undefined;
      specs.push({ first: Number(first), last: Number(last) });
    }
  }
  return specs;
}

/** `spec` against `size`: its bytes, or undefined when none of them exist. */
function resolveOne(spec: ByteRangeSpec, size: number): { start: number; end: number } | undefined {
  if ("suffix" in spec) return spec.suffix === 0 || size === 0 ? undefined : { start: Math.max(0, size - spec.suffix), end: size };
  if (spec.first >= size) return undefined;
  return { start: spec.first, end: Math.min(spec.last ?? size - 1, size - 1) + 1 };
}

/** `specs` against `size`. Several ranges are answered whole when any is satisfiable: multipart is not served. */
export function resolveByteRanges(specs: readonly ByteRangeSpec[], size: number): ResolvedRange {
  const resolved = specs.map((spec) => resolveOne(spec, size));
  if (resolved.every((range) => range === undefined)) return { kind: "unsatisfiable" };
  const [only] = resolved;
  return resolved.length === 1 && only !== undefined ? { kind: "part", ...only } : { kind: "whole" };
}

/** One entity-tag of a list, weak or strong, and the comma after it (RFC 9110 §8.8.3). */
const ENTITY_TAG = /^[ \t]*(W\/)?"([\x21\x23-\x7e]*)"[ \t]*(,|$)/;
/** One strong entity-tag alone, spaces around it aside. */
const STRONG_TAG = /^[ \t]*"([\x21\x23-\x7e]*)"[ \t]*$/;
/** A bare tag's characters: an entity-tag's, without `"` or `,`, so a list is never read as one tag. */
const BARE_TAG = /^[\x21\x23-\x2b\x2d-\x7e]+$/;

/** The entity-tags of a list (§8.8.3), each its opaque tag and whether it is weak; undefined when `text` is no list. */
function entityTags(text: string): { readonly tag: string; readonly weak: boolean }[] | undefined {
  const tags: { tag: string; weak: boolean }[] = [];
  let rest = text;
  for (;;) {
    // A list's empty elements are allowed (§5.6.1).
    rest = rest.replace(/^[ \t,]+/, "");
    if (rest === "") return tags.length === 0 ? undefined : tags;
    const match = ENTITY_TAG.exec(rest);
    if (match === null) return undefined;
    tags.push({ tag: match[2] as string, weak: match[1] !== undefined });
    rest = rest.slice(match[0].length);
  }
}

/** An `If-Match`: any entity-tag (`*`), or the strong ones it names; a weak one never matches, so it is dropped. */
export type IfMatch = "*" | readonly string[];

/**
 * The `If-Match` of `text` (§13.1.1), or undefined when it is none. The parameter may also be one tag without its
 * quotes (`9f2c…`) and commas, as `range` may leave out `bytes=`.
 */
export function parseIfMatch(text: string, quotes: "required" | "optional"): IfMatch | undefined {
  const trimmed = text.trim();
  if (trimmed === "*") return "*";
  if (quotes === "optional" && BARE_TAG.test(trimmed)) return [trimmed];
  return entityTags(text)
    ?.filter(({ weak }) => !weak)
    .map(({ tag }) => tag);
}

/** Whether `ifMatch` passes for a file whose entity-tag is `etag`, compared strongly. */
export const ifMatchPasses = (ifMatch: IfMatch, etag: string | undefined): boolean => ifMatch === "*" || (etag !== undefined && ifMatch.includes(etag));

/** An `If-None-Match`: any entity-tag (`*`), or the opaque tags it names, weak and strong alike. */
export type IfNoneMatch = "*" | readonly string[];

/**
 * The `If-None-Match` of `text` (§13.1.2), or undefined when it is none. It is compared weakly, so a weak tag
 * (`W/"9f2c…"`) names the same tag as the strong one (`"9f2c…"`).
 */
export function parseIfNoneMatch(text: string): IfNoneMatch | undefined {
  if (text.trim() === "*") return "*";
  return entityTags(text)?.map(({ tag }) => tag);
}

/** Whether `ifNoneMatch` matches a file whose entity-tag is `etag`, compared weakly; `*` matches any file. */
export const ifNoneMatchMatches = (ifNoneMatch: IfNoneMatch, etag: string | undefined): boolean =>
  ifNoneMatch === "*" || (etag !== undefined && ifNoneMatch.includes(etag));

/**
 * The tag of an `If-Range` (§13.1.5): the opaque tag of one strong entity-tag, or undefined for anything else. A date
 * (a binary route sends no `Last-Modified` to compare it with), a weak tag (which a client must not send), a list and
 * text that is no entity-tag never match.
 */
export function parseIfRange(text: string): string | undefined {
  return STRONG_TAG.exec(text)?.[1];
}

/** Whether a range sent with the `If-Range` `ifRange` is served for a file whose entity-tag is `etag`: compared strongly. */
export const ifRangePasses = (ifRange: string | undefined, etag: string | undefined): boolean => ifRange !== undefined && ifRange === etag;
