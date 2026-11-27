import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { GROUP_SIZE } from "../../src/private-sync/merkle/index.js";
import { DEFAULT_WINDOW_HEIGHTS } from "../../src/private-sync/tables/follow/window.js";
import {
  answerBytes,
  blockMasksBytes,
  COMMITMENT_ENTRY_BYTES,
  FIRST_COIN_CHANGE_BYTES,
  FIRST_COIN_MAP_ENTRY_BYTES,
  FIRST_COIN_RECORD_BYTES,
  IPIR_SP_1,
  MANIFEST_NAMES,
  masksBytes,
  NAME_FIELDS,
  NULLIFIER_ENTRY_BYTES,
  NULLIFIER_RECORD,
  READ_RECORD_BYTES,
  requestBytes,
  ROUTE_REFUSALS,
  SPEND_CHUNK_ENTRIES,
  SPEND_INDEX_ENTRY_BYTES,
  SPEND_MAGIC,
} from "../../src/private-sync/tables/index.js";
import { GENERATIONS_TOPIC } from "../../src/private-sync/tables/module/topic.js";
import {
  anchors,
  DOCS,
  docPages,
  GENERATED,
  glossary,
  INDEX,
  linkProblems,
  masksWithTag,
  nullifierLeftovers,
  busyAnswers,
  pageLinks,
  phraseHits,
  proseLines,
  reached,
  read,
  ROOT,
  SERVER_SIDE,
  sentences,
  slug,
  VECTORS,
  VECTORS_PAGE,
} from "./documents.js";

/**
 * The client documents of private sync (`docs/private-sync/`) as one set: the index reaches every page and every
 * vectors folder; every link resolves, its anchor to a heading; every format the library defines has a page the index
 * reaches; each thing has one name, spelt as the code spells it; the sizes a hand-written page gives are the table
 * layer's; no page holds the earlier nullifier design; a decoded answer is never called authenticated, and every
 * record has its row in `what-is-authenticated.md`; no client page holds a network rule of the server's side, and
 * every refusal's status is the routes'; and no page names a sync server but the one address line. Each check has
 * its negative control.
 */

const PAGES = docPages();
const ALL = [...PAGES, VECTORS_PAGE];
const HAND_WRITTEN = ALL.filter((p) => !GENERATED.includes(p));
const CLIENT = ALL.filter((p) => !SERVER_SIDE.includes(p));
const text = new Map(ALL.map((p) => [p, read(p)]));
const page = (p: string): string => text.get(p) ?? read(p);
const doc = (p: string): string => `${DOCS}/${p}`;

describe("the index reaches everything, and every link resolves", () => {
  it("every relative link resolves to a file, and its anchor to a heading", () => {
    expect(PAGES.length).toBeGreaterThan(40);
    expect(linkProblems(ALL, page)).toEqual([]);
  });

  it("every page and every vectors folder is reached from the index", () => {
    const seen = reached(INDEX, new Set(ALL), page);
    expect(PAGES.filter((p) => !seen.has(p))).toEqual([]);
    expect(seen.has(VECTORS_PAGE)).toBe(true);
    const folders = readdirSync(path.join(ROOT, VECTORS), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    const linked = [...seen].filter((f) => f.startsWith(`${VECTORS}/`)).map((f) => f.slice(VECTORS.length + 1).split("/")[0]);
    expect(folders.filter((f) => !linked.includes(f))).toEqual([]);
  });

  describe("negative controls", () => {
    it("a GitHub anchor: lower case, punctuation dropped, spaces as hyphens; repeats numbered", () => {
      expect(slug("What changed since the wallet's copy")).toBe("what-changed-since-the-wallets-copy");
      expect(slug("`file/paths`: the closed roots")).toBe("filepaths-the-closed-roots");
      expect(slug("Full or short: what the server learns")).toBe("full-or-short-what-the-server-learns");
      expect([...anchors("# A\n## B b\n```\n## not\n```\n## B b\n")]).toEqual(["a", "b-b", "b-b-1"]);
    });

    it("a link to a missing file or heading is a problem", () => {
      const pages: Record<string, string> = {
        [doc("x.md")]: "[a](common/calls.md#the-route) [b](common/nothing.md) [c](common/calls.md#nothing) [d](#here)\n## Here\n",
      };
      const t = (p: string): string => pages[p] ?? read(p);
      expect(linkProblems([doc("x.md")], t)).toEqual([
        `${doc("x.md")}:1: common/nothing.md: ${doc("common/nothing.md")} does not exist`,
        `${doc("x.md")}:1: common/calls.md#nothing: ${doc("common/calls.md")} has no heading #nothing`,
      ]);
    });

    it("a page no link reaches is not reached", () => {
      const pages: Record<string, string> = { [INDEX]: "[c](common/calls.md)\n", [doc("common/calls.md")]: "" };
      const seen = reached(INDEX, new Set(Object.keys(pages)), (p) => pages[p] ?? "");
      expect(seen.has(doc("common/calls.md"))).toBe(true);
      expect(seen.has(doc("common/masks.md"))).toBe(false);
    });
  });
});

/** The page of each name's file and of its table: a name the library adds with no page here fails. */
const NAME_PAGES: Record<string, { readonly file?: string; readonly table?: string }> = {
  "mod-shielded commitments": { file: "shielded/commitments-file.md", table: "shielded/read-record.md" },
  "mod-shielded nullifiers": { file: "shielded/nullifier-file.md", table: "shielded/nullifier-record.md" },
  "mod-shielded paths": { file: "shielded/path.md", table: "shielded/path.md" },
  "mod-shielded date-map": { file: "common/date-map.md" },
  "mod-dust spends": { file: "dust/spend-file.md" },
  "mod-dust paths": { file: "dust/commitment-path.md", table: "dust/commitment-path.md" },
  "mod-dust first-coins": { file: "dust/first-coins.md", table: "dust/first-coins.md" },
  "mod-dust first-coins-changes": { file: "dust/first-coins.md" },
  "mod-dust generation-paths": { file: "dust/generation-path.md", table: "dust/generation-path.md" },
  "mod-dust date-map": { file: "common/date-map.md" },
};

/** The other formats: each page holds its marker. */
const FORMAT_PAGES: readonly (readonly [format: string, page: string, marker: string])[] = [
  ["the manifest", "common/manifest.md", "`format`"],
  ["the Dust spend file's index", "dust/spend-file.md", "spends-chunks"],
  ["the refusal body", "common/refusals.md", '{ "code", "message", "latest", "manifest" }'],
  ["the call", "common/calls.md", "requestRange"],
  ["the masks route", "common/masks.md", "/masks/<name>/<table>/<block>"],
  ["the date map", "common/date-map.md", "LEB128"],
  ["the Dust spend chunk", "dust/spend-file.md", SPEND_MAGIC],
  ["the IPIR+SP request", "ipir-sp/request-and-answer.md", "RNQ3"],
  ["the IPIR+SP answer", "ipir-sp/request-and-answer.md", "RNR2"],
  ["the IPIR+SP masks file", "ipir-sp/request-and-answer.md", "RNP3"],
  ["the setup identifier", "ipir-sp/setup-identifier.md", "/umbradb-without-columns-v1/"],
  ["the topic's message", "common/generations-topic.md", `\`${GENERATIONS_TOPIC}\``],
  ["the HTTP exchange format", "common/binary-routes.md", "BODY <n>"],
];

describe("every format has a page the index reaches", () => {
  const seen = reached(INDEX, new Set(ALL), page);

  it("every name of both manifests, its file and its table", () => {
    const names = MANIFEST_NAMES.map((d) => `${d.module} ${d.name}`);
    expect(Object.keys(NAME_PAGES).sort()).toEqual([...names].sort());
    for (const d of MANIFEST_NAMES) {
      const pages = NAME_PAGES[`${d.module} ${d.name}`]!;
      for (const [part, p] of Object.entries(pages)) {
        expect(seen.has(doc(p)), `${d.module} ${d.name} ${part}: ${p}`).toBe(true);
        expect(page(doc(p)), `${p} names ${d.name}`).toMatch(new RegExp(`\`[^\`\\n]*(?<![\\w-])${d.name}(?![\\w-])[^\`\\n]*\``));
      }
      expect(pages.table !== undefined, `${d.module} ${d.name}: a table's page`).toBe(d.tableBytes !== undefined);
    }
  });

  it.each(FORMAT_PAGES.map((f) => [f[0], f[1], f[2]]))("%s: %s", (_format, p, marker) => {
    expect(seen.has(doc(p))).toBe(true);
    expect(page(doc(p))).toContain(marker);
  });

  it("every refusal of the routes, in the refusals' page and what a client does", () => {
    for (const rule of ROUTE_REFUSALS) expect(page(doc("common/refusals.md"))).toContain(`\`${rule.code}\``);
  });
});

describe("one name for each thing", () => {
  const terms = glossary(page(INDEX));
  const outsideGlossary = (p: string): string => (p === INDEX ? page(p).split("\n## Glossary")[0]! : page(p));

  it("the glossary gives each term the words not used for it, and no page uses them", () => {
    expect(terms.length).toBeGreaterThanOrEqual(19);
    for (const { term, notUsed } of terms) expect(notUsed.length, term).toBeGreaterThan(0);
    const hits = ALL.flatMap((p) =>
      terms.flatMap(({ term, notUsed }) => notUsed.flatMap((w) => phraseHits(outsideGlossary(p), w).map((line) => `${p}:${line}: "${w}" (${term})`))),
    );
    expect(hits).toEqual([]);
  });

  it("the topics are spelt as the code serves them", () => {
    const wrong = ALL.flatMap((p) => phraseHits(page(p), "mod-shielded/generations").concat(phraseHits(page(p), "mod-dust/generations")).map((l) => `${p}:${l}`));
    expect(wrong).toEqual([]);
    expect(page(doc("common/generations-topic.md"))).toContain("`mod-shielded.generations`");
  });

  it("every module id a page names is a module of the code", () => {
    const modules = new Set(readdirSync(path.join(ROOT, "src/features")).filter((d) => d.startsWith("mod-")));
    const unknown = ALL.flatMap((p) =>
      proseLines(page(p)).flatMap(({ line, text: t }) =>
        [...t.matchAll(/(?<![\w/-])(mod-(?:shielded|dust)[a-z-]*?)(?=[^a-z-]|$)/g)].map((m) => m[1]!).filter((id) => !modules.has(id)).map((id) => `${p}:${line}: ${id}`),
      ),
    );
    expect(unknown).toEqual([]);
  });

  it("every manifest field a page writes as <name>.<field> is the manifest's", () => {
    const names = new Set(MANIFEST_NAMES.map((d) => d.name));
    const profile = new Set(Object.keys(IPIR_SP_1));
    const parameters = new Set(["nightDustRatio", "generationDecayRate", "dustGracePeriodSeconds"]);
    const wrong = ALL.flatMap((p) =>
      proseLines(page(p)).flatMap(({ line, text: t }) =>
        [...t.matchAll(/`([a-z][a-z-]*)\.([A-Za-z]+)`/g)].flatMap(([, owner, field]) => {
          const ok = names.has(owner!) ? (NAME_FIELDS as readonly string[]).includes(field!) : owner === "profile" ? profile.has(field!) : owner === "parameters" ? parameters.has(field!) : true;
          return ok ? [] : [`${p}:${line}: ${owner}.${field}`];
        }),
      ),
    );
    expect(wrong).toEqual([]);
  });

  it("no page uses the earlier route forms", () => {
    const old = ALL.flatMap((p) => ["/query/read", "/dust/", "file/nullifiers-next"].flatMap((f) => phraseHits(page(p), f).map((l) => `${p}:${l}: ${f}`)));
    expect(old).toEqual([]);
  });

  it("negative control: a word not used is found, in prose only", () => {
    expect(phraseHits("A batch of requests.\n```\nbatch\n```\n", "batch")).toEqual([1]);
    expect(phraseHits("batched", "batch")).toEqual([]);
  });
});

/**
 * A size a hand-written page gives, with the library's value: the pattern, read in the sentences that match `about`
 * when one is given.
 */
const SIZES: readonly (readonly [what: string, pattern: RegExp, truth: number, about?: RegExp])[] = [
  ["a request at 2,048 rows", /\b(\d[\d,]*) at 2,048 rows\b/g, requestBytes(IPIR_SP_1, 2048)],
  ["a column block's masks", /\b(\d[\d,]*) bytes a block\b|masks are (\d[\d,]*) bytes/g, blockMasksBytes(IPIR_SP_1), /masks/],
  ["a commitments entry", /\b(\d+)(?:-byte entry per| bytes per shielded output| bytes each, in tree order)/g, COMMITMENT_ENTRY_BYTES],
  ["a read record", /^(\d+) bytes, record p for tree position p/g, READ_RECORD_BYTES],
  ["a nullifier entry", /\b(\d+) bytes a nullifier\b|first (\d+) bytes of each (?:shielded )?nullifier/g, NULLIFIER_ENTRY_BYTES],
  ["a nullifier record", /\b(\d+)-byte (?:nullifier )?records?\b|\*\*(\d+) bytes\*\*: bytes 7 to 31/g, NULLIFIER_RECORD.bytes, /ullifier/],
  ["a first-coin record", /first-coin records, (\d+) bytes each/g, FIRST_COIN_RECORD_BYTES],
  ["a first-coins map entry", /(\d+) bytes a first coin/g, FIRST_COIN_MAP_ENTRY_BYTES],
  ["a change-log entry", /entries of the height, (\d+) bytes each|(\d+)-byte records of the change log/g, FIRST_COIN_CHANGE_BYTES],
  ["a group record", /group record is (\d[\d,]*) bytes/g, MANIFEST_NAMES.find((d) => d.name === "paths")!.tableBytes!],
  ["a spend chunk's entries", /chunks of (\d[\d,]*) entries/g, SPEND_CHUNK_ENTRIES],
  ["a spend index entry", /is (\d+) bytes a chunk/g, SPEND_INDEX_ENTRY_BYTES],
  ["the window", /up to the last (\d+)\b|the last (\d+) heights/g, DEFAULT_WINDOW_HEIGHTS],
  ["the requests of a full call", /full call\*{0,2} holds (\d+) requests|one table of (\d+) requests|A full call is (\d+) requests/g, IPIR_SP_1.callRequests],
  ["a group's positions", /groups of (\d+)\b/g, GROUP_SIZE],
];

const number = (s: string): number => Number(s.replace(/,/g, ""));

describe("the sizes the hand-written pages give are the table layer's", () => {
  it.each(SIZES.map((s) => [s[0], s[1], s[2], s[3]] as const))("%s", (_what, pattern, truth, about) => {
    const found = HAND_WRITTEN.flatMap((p) =>
      sentences(page(p))
        .filter(({ text: t }) => about === undefined || about.test(t))
        .flatMap(({ line, text: t }) => [...t.matchAll(pattern)].map((m) => ({ at: `${p}:${line}`, value: number(m.slice(1).find((g) => g !== undefined)!) }))),
    );
    expect(found.length, "the pattern matches at least once").toBeGreaterThan(0);
    expect(found.filter((f) => f.value !== truth)).toEqual([]);
  });

  it("the IPIR+SP sizes table: requests by rows, answers and masks files by columns", () => {
    const shapes = [2048, 4096, 8192, 16384, 32768];
    const row = (label: string): number[] => {
      const line = page(doc("ipir-sp/request-and-answer.md")).split("\n").find((l) => l.startsWith(`| ${label} |`));
      expect(line, label).toBeDefined();
      return line!.split("|").slice(2, -1).map((c) => number(c.trim()));
    };
    expect(row("A request, by rows (bytes)")).toEqual(shapes.map((r) => requestBytes(IPIR_SP_1, r)));
    expect(row("An answer, by columns (bytes)")).toEqual(shapes.map((c) => answerBytes(IPIR_SP_1, c)));
    // The masks file is its blocks' masks after a header of 36 bytes, a magic and the setup identifier, as a request's.
    expect(row("The masks file, by columns (bytes)")).toEqual(shapes.map((c) => 36 + masksBytes(IPIR_SP_1, c)));
  });

  it("negative control: a size off by one is found", () => {
    const [, pattern, truth] = SIZES[0]!;
    const found = [..."A request is 40,229 at 2,048 rows.".matchAll(pattern)].map((m) => number(m[1]!));
    expect(found).toEqual([truth + 1]);
  });
});

/** Files whose text the nullifier check reads: every page, the vectors' text files and the generators. */
function leftoverFiles(): string[] {
  const vectors = (readdirSync(path.join(ROOT, VECTORS), { recursive: true }) as string[])
    .filter((f) => /\.(json|txt|md|sql|ts)$/.test(f))
    .map((f) => `${VECTORS}/${f}`);
  const scripts = readdirSync(path.join(ROOT, "scripts/private-sync")).map((f) => `scripts/private-sync/${f}`);
  return [...ALL, ...vectors, ...scripts];
}

/** A file's text, the index's without its glossary, which lists the words not used. */
const withoutGlossary = (file: string): string => (file === INDEX ? read(file).split("\n## Glossary")[0]! : read(file));

describe("no leftover of the earlier nullifier design", () => {
  it("no page, vector text or generator holds the second file, a bucket, a short entry or a long record", () => {
    const files = leftoverFiles();
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((f) => nullifierLeftovers(f, withoutGlossary(f)))).toEqual([]);
  });

  it("negative controls: each is found; the 36-byte commitments entry and request header are not", () => {
    expect(nullifierLeftovers("x", "Read `file/nullifiers-next` too.")).toEqual(["x:1: nullifiers-next"]);
    expect(nullifierLeftovers("x", "Nullifiers go to buckets.")).toEqual(["x:1: a bucket"]);
    expect(nullifierLeftovers("x", "`nullifiers` holds 4 bytes a nullifier.")).toEqual(["x:1: a nullifier entry of 3 or 4 bytes"]);
    expect(nullifierLeftovers("x", "A nullifier's record is 40 bytes.")).toEqual(["x:1: a nullifier record of 36 or 40 bytes"]);
    expect(nullifierLeftovers("x", "A commitments entry is 36 bytes. The request's 36-byte header.")).toEqual([]);
    expect(nullifierLeftovers("x", "2,865 nullifiers (20 KB in the two parts of their file).")).toEqual(["x:1: a nullifier file in two parts"]);
  });
});

/** What a sentence says of decoding that it may not: that decoding authenticates or verifies. */
function decodingClaims(file: string, body: string): string[] {
  return sentences(body)
    .filter(({ text: s }) => /decod/i.test(s) && /\b(authenticat\w*|verif\w*)\b/i.test(s) && !/\b(not|no|nothing|never|un\w*authenticated|unauthenticated)\b/i.test(s))
    .map(({ line }) => `${file}:${line}`);
}

describe("decoding and authentication", () => {
  it("a paragraph that cites 2^-128 names the recorded tables", () => {
    const wrong = ALL.flatMap((p) => sentences(page(p)).filter((s) => s.text.includes("2^-128") && !/recorded/.test(s.text)).map((s) => `${p}:${s.line}`));
    expect(wrong).toEqual([]);
  });

  it("no page says a decoded answer or record is authenticated or verified by its decoding", () => {
    expect(ALL.flatMap((p) => decodingClaims(p, page(p)))).toEqual([]);
    expect(decodingClaims("x", "A decoded record is authenticated by its decoding.")).toEqual(["x:1"]);
    expect(decodingClaims("x", "A decoded record is not authenticated by its decoding.")).toEqual([]);
  });

  it("every record and file entry of the manifests has its row in what-is-authenticated.md, whose links resolve", () => {
    const body = page(doc("what-is-authenticated.md"));
    const marked = new Set(
      body
        .split("\n")
        .filter((l) => l.startsWith("| `mod-"))
        .flatMap((l) => [...l.split(" | ")[0]!.matchAll(/`(mod-[a-z]+)` `([a-z-]+)` \((file|table)\)/g)].map((m) => `${m[1]} ${m[2]} ${m[3]}`)),
    );
    const expected = MANIFEST_NAMES.flatMap((d) => [`${d.module} ${d.name} file`, ...(d.tableBytes === undefined ? [] : [`${d.module} ${d.name} table`])]);
    expect([...marked].sort()).toEqual([...expected].sort());
    for (const row of ["The manifest and its roots", "Masks"]) expect(body).toContain(`| ${row} |`);
    expect(linkProblems([doc("what-is-authenticated.md")], page)).toEqual([]);
    expect(pageLinks(doc("what-is-authenticated.md")).length).toBeGreaterThan(30);
  });
});

/** What a client page says of the server's admission of calls, which only the server's pages may. */
function networkWords(file: string, body: string): string[] {
  return proseLines(body)
    .filter(({ text: t }) => /\bbusy\b|\bqueue[ds]?\b|\bgates?\b|\bin flight\b/i.test(t))
    .map(({ line }) => `${file}:${line}`);
}

describe("network rules", () => {
  const rules = JSON.parse(read(`${VECTORS}/calls/refusals.json`)) as { cases: { status: number; headers: Record<string, string>; body: { code: string } | { error: { code: string } } }[] };
  const statusOf = new Map(rules.cases.filter((c) => "code" in c.body).map((c) => [(c.body as { code: string }).code, c.status]));
  const withRetry = new Set(rules.cases.filter((c) => "retry-after" in c.headers).map((c) => c.status));

  it("outside the server's pages, no page mentions busy, a queue, a gate or answers in flight", () => {
    expect(CLIENT.flatMap((p) => networkWords(p, page(p)))).toEqual([]);
    expect(networkWords("x", "A call is refused as busy.")).toEqual(["x:1"]);
  });

  it("no page says a route answers the add-on's busy with 503 or Retry-After: the routes have no refusal for it", () => {
    const files = [...ALL, "docs/operator-guide.md"];
    expect(files.flatMap((f) => busyAnswers(f, read(f)))).toEqual([]);
    expect(busyAnswers("x", "A call refused as busy is answered 503 with Retry-After.")).toEqual(["x:1"]);
    expect(busyAnswers("x", "A call refused as busy reaches the client as 500.")).toEqual([]);
  });

  it("every status a client page gives with a refusal's code is the routes'", () => {
    expect([...statusOf.keys()].sort()).toEqual(ROUTE_REFUSALS.filter((r) => r.body).map((r) => r.code).sort());
    const pages = CLIENT.filter((p) => p !== doc("common/parameters.md"));
    const wrong = pages.flatMap((p) =>
      proseLines(page(p)).flatMap(({ line, text: t }) =>
        [...t.matchAll(/\b(\d{3})`?\s+`?(not-ready|chain-changed|era-changed|height-gone|height-ahead|bad-call)\b/g)]
          .filter((m) => statusOf.get(m[2]!) !== Number(m[1]))
          .map((m) => `${p}:${line}: ${m[1]} ${m[2]}`),
      ),
    );
    expect(wrong).toEqual([]);
  });

  it("no page has a wallet fetch masks with a tag: the masks route has none, and answers If-Match naming one with 412", () => {
    expect(ALL.flatMap((p) => masksWithTag(p, page(p)))).toEqual([]);
    // Negative controls: the sentence and the code comment a page held, each found; the refusal's row and "no" are not.
    expect(masksWithTag("x", "Decode with the masks of that height: fetch the masks with the\n  manifest's `etag` and pair them.")).toEqual(["x:1"]);
    expect(masksWithTag("x", "```ts\n// Its masks fetched with that\n// manifest's etag.\n```")).toEqual(["x:2"]);
    expect(masksWithTag("x", "| 412 | `precondition-failed` | The masks route with an `If-Match` naming a tag |")).toEqual([]);
    expect(masksWithTag("x", "Fetch each block's masks at the height, with no `If-Match`.")).toEqual([]);
    expect(masksWithTag("x", "The file's byte ranges with `If-Match`, and the masks of the changed blocks.")).toEqual([]);
  });

  it("a client page gives Retry-After only with a refusal that carries it", () => {
    expect([...withRetry].sort()).toEqual([409, 503]);
    const wrong = CLIENT.flatMap((p) =>
      proseLines(page(p))
        .filter(({ text: t }) => t.includes("Retry-After") && !/\b(409|503)\b|not-ready|height-ahead/.test(t))
        .map(({ line }) => `${p}:${line}`),
    );
    expect(wrong).toEqual([]);
  });
});

describe("no invented address", () => {
  const reaching = page(doc("reaching-a-server.md"));

  it("the one address line says `not published` or holds one base URL, and no other page names a host", () => {
    const lines = ALL.flatMap((p) => proseLines(page(p)).filter((l) => l.text.startsWith("**Address:**")).map((l) => ({ p, ...l })));
    expect(lines.map((l) => l.p)).toEqual([doc("reaching-a-server.md")]);
    expect(lines[0]!.text).toMatch(/^\*\*Address:\*\* `(not published|https:\/\/[a-z0-9.-]+(:\d+)?)`$/);
    // Every other URL of the pages is a public repository's.
    const urls = ALL.flatMap((p) => [...page(p).matchAll(/https?:\/\/[^\s)`>"']+/g)].map((m) => ({ p, url: m[0] })));
    expect(urls.filter(({ url }) => !url.startsWith("https://github.com/") && !url.includes("<"))).toEqual([]);
  });

  it("the page's Preprod genesis is UmbraDB's, and the recorded tape's when it is at hand", () => {
    const genesis = /^\*\*Preprod genesis:\*\* `([0-9a-f]{64})`$/m.exec(reaching)?.[1];
    expect(genesis).toBeDefined();
    const networks = JSON.parse(read("src/ledger/networks.json")) as unknown;
    expect(JSON.stringify(networks)).toContain(`0x${genesis}`);
    const tapes = process.env.UMBRADB_TAPES;
    if (tapes !== undefined) {
      const tape = readFileSync(path.join(tapes, "preprod-0-10000.tape.jsonl"), "utf8").split("\n");
      const block0 = tape.map((l) => (l === "" ? null : (JSON.parse(l) as { method?: string; params?: unknown[]; result?: unknown }))).find((r) => r?.method === "chain_getBlockHash" && r.params?.[0] === 0);
      expect(block0?.result).toBe(`0x${genesis}`);
    }
  });
});

describe("one section says that a match is a candidate, and each prefix file's page links to it", () => {
  it.each(["shielded/commitments-file.md", "shielded/scan.md", "shielded/nullifier-file.md", "dust/spend-file.md", "dust/first-coins.md"])("%s", (p) => {
    expect(anchors(page(doc("common/manifest.md"))).has("every-match-is-a-candidate")).toBe(true);
    expect(pageLinks(doc(p)).some((l) => l.file === doc("common/manifest.md") && l.anchor === "every-match-is-a-candidate")).toBe(true);
  });
});

describe("the index's list of generated pages", () => {
  it("names each generator, and each exists", () => {
    const index = page(INDEX);
    for (const script of ["manifest-document.ts", "table-layout-document.ts", "calls-documents.ts", "vectors-bundle.ts"]) {
      expect(index).toContain(`scripts/private-sync/${script}`);
      expect(readdirSync(path.join(ROOT, "scripts/private-sync"))).toContain(script);
    }
    for (const generated of GENERATED) expect(index).toContain(`(${generated.slice(DOCS.length + 1)})`);
  });
});
