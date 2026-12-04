import { describe, expect, it } from "vitest";
import {
  ifMatchPasses,
  ifNoneMatchMatches,
  ifRangePasses,
  parseByteRanges,
  parseIfMatch,
  parseIfNoneMatch,
  parseIfRange,
  resolveByteRanges,
} from "../../src/runner/byte-ranges.js";

/**
 * Byte ranges (`src/runner/byte-ranges.ts`): the forms RFC 9110 §14.1.2 writes, resolved against a size; and the
 * preconditions `If-Match`, `If-None-Match` and `If-Range` (§13.1), read and compared with a file's entity-tag.
 */

const resolve = (text: string, size: number) => {
  const specs = parseByteRanges(text, "optional");
  if (specs === undefined) throw new Error(`${text} did not parse`);
  return resolveByteRanges(specs, size);
};

describe("parseByteRanges", () => {
  it("reads each form, with spaces and empty list elements around commas", () => {
    expect(parseByteRanges("bytes=0-499", "required")).toEqual([{ first: 0, last: 499 }]);
    expect(parseByteRanges("BYTES = 500-", "required")).toEqual([{ first: 500 }]);
    expect(parseByteRanges("bytes=-500", "required")).toEqual([{ suffix: 500 }]);
    expect(parseByteRanges("bytes=0-0, ,-1", "required")).toEqual([{ first: 0, last: 0 }, { suffix: 1 }]);
  });

  it("requires the unit in the header only", () => {
    expect(parseByteRanges("0-9", "required")).toBeUndefined();
    expect(parseByteRanges("0-9", "optional")).toEqual([{ first: 0, last: 9 }]);
    expect(parseByteRanges("bytes=0-9", "optional")).toEqual([{ first: 0, last: 9 }]);
  });

  it("refuses what is no range", () => {
    for (const text of ["", "bytes=", "bytes=-", "bytes=5-4", "bytes=a-b", "bytes=1-2-3", "bytes=+1-2", "items=0-9", "bytes=0x1-"]) {
      expect(parseByteRanges(text, "required"), text).toBeUndefined();
    }
  });
});

describe("resolveByteRanges", () => {
  it("gives a single range's bytes, end exclusive, its last clipped to the file", () => {
    expect(resolve("0-499", 1000)).toEqual({ kind: "part", start: 0, end: 500 });
    expect(resolve("500-", 1000)).toEqual({ kind: "part", start: 500, end: 1000 });
    expect(resolve("-300", 1000)).toEqual({ kind: "part", start: 700, end: 1000 });
    expect(resolve("-3000", 1000)).toEqual({ kind: "part", start: 0, end: 1000 });
    expect(resolve("990-99999999999999999999", 1000)).toEqual({ kind: "part", start: 990, end: 1000 });
  });

  it("finds a range none of whose bytes exist unsatisfiable", () => {
    expect(resolve("1000-", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(resolve("-0", 1000)).toEqual({ kind: "unsatisfiable" });
    expect(resolve("-5", 0)).toEqual({ kind: "unsatisfiable" });
    expect(resolve("0-", 0)).toEqual({ kind: "unsatisfiable" });
  });

  it("answers several ranges whole when any is satisfiable", () => {
    expect(resolve("0-1,5-6", 10)).toEqual({ kind: "whole" });
    expect(resolve("0-1,50-60", 10)).toEqual({ kind: "whole" });
    expect(resolve("20-30,50-60", 10)).toEqual({ kind: "unsatisfiable" });
  });
});

describe("parseIfMatch", () => {
  it("reads *, and a list's strong tags, dropping weak ones", () => {
    expect(parseIfMatch(" * ", "required")).toBe("*");
    expect(parseIfMatch(' "x", ,W/"y","a,b" ', "required")).toEqual(["x", "a,b"]);
    expect(parseIfMatch('W/"y"', "required")).toEqual([]);
  });

  it("takes one bare tag in the parameter only", () => {
    expect(parseIfMatch("v1", "required")).toBeUndefined();
    expect(parseIfMatch("v1", "optional")).toEqual(["v1"]);
    expect(parseIfMatch('"v1"', "optional")).toEqual(["v1"]);
    expect(parseIfMatch("a,b", "optional")).toBeUndefined();
    expect(parseIfMatch('"a,b"', "optional")).toEqual(["a,b"]);
  });

  it("refuses what is no list", () => {
    for (const text of ["", " , ", '"abc" x', '"abc', 'a"b', "Wed, 21 Oct 2015 07:28:00 GMT"]) expect(parseIfMatch(text, "optional"), text).toBeUndefined();
  });
});

describe("ifMatchPasses", () => {
  it("passes * and a list naming the etag; never a file without one", () => {
    expect(ifMatchPasses("*", undefined)).toBe(true);
    expect(ifMatchPasses(["x", "abc"], "abc")).toBe(true);
    expect(ifMatchPasses(["abd"], "abc")).toBe(false);
    expect(ifMatchPasses(["abc"], undefined)).toBe(false);
  });
});

describe("parseIfNoneMatch", () => {
  it("reads *, and a list's tags, weak and strong alike", () => {
    expect(parseIfNoneMatch(" * ")).toBe("*");
    expect(parseIfNoneMatch(' "x", ,W/"y","a,b" ')).toEqual(["x", "y", "a,b"]);
    expect(parseIfNoneMatch('W/"y"')).toEqual(["y"]);
  });

  it("refuses what is no list, a bare tag and * in a list among them", () => {
    for (const text of ["", " , ", "v1", '"abc" x', '"abc', 'a"b', '*, "x"', "Wed, 21 Oct 2015 07:28:00 GMT"]) expect(parseIfNoneMatch(text), text).toBeUndefined();
  });
});

describe("ifNoneMatchMatches", () => {
  it("matches * for any file, and a list naming the etag weakly; never a file without one", () => {
    expect(ifNoneMatchMatches("*", undefined)).toBe(true);
    expect(ifNoneMatchMatches("*", "abc")).toBe(true);
    expect(ifNoneMatchMatches(parseIfNoneMatch('W/"abc"') as string[], "abc")).toBe(true);
    expect(ifNoneMatchMatches(parseIfNoneMatch('"x", "abc"') as string[], "abc")).toBe(true);
    expect(ifNoneMatchMatches(["abd"], "abc")).toBe(false);
    expect(ifNoneMatchMatches(["abc"], undefined)).toBe(false);
  });
});

describe("parseIfRange", () => {
  it("reads one strong entity-tag, spaces around it aside", () => {
    expect(parseIfRange('"abc"')).toBe("abc");
    expect(parseIfRange(' \t"a,b" ')).toBe("a,b");
  });

  it("reads no tag from a weak tag, a date, a list, * or text that is no entity-tag", () => {
    for (const text of ['W/"abc"', "Wed, 21 Oct 2015 07:28:00 GMT", '"a", "b"', '"a",', "*", "abc", '"abc', ""]) expect(parseIfRange(text), text).toBeUndefined();
  });
});

describe("ifRangePasses", () => {
  it("passes only the file's etag, compared strongly; never no tag or a file without one", () => {
    expect(ifRangePasses(parseIfRange('"abc"'), "abc")).toBe(true);
    expect(ifRangePasses(parseIfRange('"abd"'), "abc")).toBe(false);
    expect(ifRangePasses(parseIfRange('W/"abc"'), "abc")).toBe(false);
    expect(ifRangePasses(parseIfRange("Wed, 21 Oct 2015 07:28:00 GMT"), "abc")).toBe(false);
    expect(ifRangePasses("abc", undefined)).toBe(false);
    expect(ifRangePasses(undefined, undefined)).toBe(false);
  });
});
