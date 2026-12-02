/**
 * Writes the vectors bundle's list, `test/private-sync/vectors/bundle.json`, and its page, `README.md` beside it, from
 * the folder as it stands and the table of sets below: per vectors folder, the item of the specification's list of
 * vectors it serves, the document that describes it, the files that read it, how it is written, and per file its
 * length and SHA-256. `test/private-sync/vectors-bundle.test.ts` fails when either differs from what this writes.
 *
 *     node --import tsx scripts/private-sync/vectors-bundle.ts           # writes both
 *     node --import tsx scripts/private-sync/vectors-bundle.ts --check   # exits 1 when one is stale
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));
/** The bundle's folder, relative to the repository. */
export const VECTORS = "test/private-sync/vectors";
/** The bundle's list and its page, relative to the repository. */
export const BUNDLE_LIST = `${VECTORS}/bundle.json`;
export const BUNDLE_PAGE = `${VECTORS}/README.md`;

/** How a set's files are written. */
export type WriterKind = "write-mode" | "rust-example" | "script" | "recorded";

/** One way a set's files are written: its kind, and the command or the source it comes from. */
export interface Writer {
  readonly kind: WriterKind;
  readonly by: string;
}

/** One vectors folder. */
export interface VectorSet {
  readonly folder: string;
  /** What it holds, in one sentence. */
  readonly about: string;
  /** The items of the specification's list of vectors it serves; none for a set the list does not name. */
  readonly items: readonly number[];
  /** The pages that describe it, relative to the repository, with an anchor where a section does. */
  readonly documents: readonly string[];
  /** The files that read it, relative to the repository: tests, the helpers they read it through, Rust tests. */
  readonly readers: readonly string[];
  readonly writers: readonly Writer[];
  /** Whether writing it again gives the same bytes, and how its readers check it. */
  readonly checked: string;
}

/** An item of the specification's list of vectors: its words. */
export interface Item {
  readonly item: number;
  readonly words: string;
}

/** The specification's list of vectors, in its words. */
export const ITEMS: readonly Item[] = Object.freeze([
  { item: 1, words: "Manifests with their derived values (the worked examples, the 50-million splits among them)" },
  { item: 2, words: "A date map and the pointers it gives" },
  { item: 3, words: "Spend-file chunks and their entries" },
  { item: 4, words: "A change-log range" },
  { item: 5, words: "Scan inputs and the entries that match" },
  { item: 6, words: "A Dust chain's walk" },
  { item: 7, words: "A group with its roots and the path it gives" },
  { item: 8, words: "IPIR+SP answers for a known table and the rows they decode to" },
]);

const DOCS = "docs/private-sync";
const WRITE = (test: string): string => `UMBRADB_WRITE_VECTORS=1 npx vitest run ${test}`;
const SAME = "Its test, run without the variable, gives the set again from the code and compares it with the committed files";

/** Every vectors folder, in the folder's order. */
export const VECTOR_SETS: readonly VectorSet[] = Object.freeze([
  {
    folder: "answer-at-a-height",
    about: "A table followed over two heights, and the answers the server gives at the earlier one with the masks and cells they decode to",
    items: [8],
    documents: [`${DOCS}/ipir-sp/answer-at-a-height.md#the-test-vectors`],
    readers: ["native/ipir-sp/checks/tests/answer_at_a_height_vectors.rs", "native/ipir-sp/checks/src/answer_at_a_height.rs"],
    writers: [{ kind: "rust-example", by: "cargo run --locked --release -p ipir-sp-checks --example answer_at_a_height_vectors -- ../../test/private-sync/vectors/answer-at-a-height/answers.json (from native/ipir-sp/)" }],
    checked: "Written again, it gives the same bytes; the Rust test fails until the committed file equals them, and decodes each answer from the file alone",
  },
  {
    folder: "binary-routes",
    about: "HTTP/1.1 exchanges with UmbraDB's listener: a file route read whole, by range and with If-Match, and a query route's body and limit",
    items: [],
    documents: [`${DOCS}/common/binary-routes.md#vectors`],
    readers: ["test/private-sync/binary-routes.test.ts"],
    writers: [{ kind: "write-mode", by: WRITE("test/private-sync/binary-routes.test.ts") }],
    checked: "Each request is sent byte for byte to a listener and its answer compared",
  },
  {
    folder: "calls",
    about: "Calls, their layouts and plans, the masks route and every refusal, as JSON and as HTTP exchanges",
    items: [],
    documents: [`${DOCS}/common/calls.md#test-vectors`, `${DOCS}/common/masks.md#test-vectors`, `${DOCS}/common/refusals.md#test-vectors`],
    readers: ["test/private-sync/call-vectors.test.ts"],
    writers: [{ kind: "write-mode", by: WRITE("test/private-sync/call-vectors.test.ts") }],
    checked: SAME,
  },
  {
    folder: "commitments-file",
    about: "Commitments file entries of real Preprod outputs, the file of a recorded tape, the file of a test chain at each height, and its scan by two wallets",
    items: [5],
    documents: [`${DOCS}/shielded/commitments-file.md#test-vectors`, `${DOCS}/shielded/scan.md#test-vectors`],
    readers: ["test/private-sync/tables/shielded.test.ts", "test/features/mod-shielded-commitments/vectors.test.ts"],
    writers: [
      { kind: "recorded", by: "entries.json from the outputs of output-ciphertext/; preprod-0-10000.json by the read-only query in its source field" },
      { kind: "write-mode", by: `${WRITE("test/features/mod-shielded-commitments/vectors.test.ts")} (fixture-chain.json, scan.json)` },
    ],
    checked: "The test chain draws its nonces and points at each build, so its files are not the same bytes when written again: their readers check every entry, etag and match against the code from the inputs the files hold",
  },
  {
    folder: "date-map",
    about: "Date maps with the blocks they are written from, their bytes, the pointers they decode to and lookups: one worked by hand, one generated, Mainnet's two",
    items: [2],
    documents: [`${DOCS}/common/date-map.md#vectors`],
    readers: ["test/private-sync/tables/files/date-map-vectors.test.ts"],
    writers: [{ kind: "recorded", by: "small.json worked by hand, generated.json generated; the Mainnet files by the query recorded-chain.sql beside them" }],
    checked: "Every map is written again from its blocks and compared byte for byte, and its pointers and lookups computed again",
  },
  {
    folder: "dust-commitment-path",
    about: "A Dust chain's commitment groups at two heights with the paths they give, and the one call of a wallet's sync that reads every coin its walk reached",
    items: [7],
    documents: [`${DOCS}/dust/commitment-path.md#vectors`],
    readers: ["test/features/mod-dust-paths/vectors.test.ts"],
    writers: [{ kind: "script", by: "npx tsx test/private-sync/vectors/dust-commitment-path/write-vectors.ts" }],
    checked: "Written again by test/private-sync/vectors-writers.test.ts and compared byte for byte; its reader computes every value again from the code and the test chain",
  },
  {
    folder: "dust-events",
    about: "Real Preprod and Mainnet Dust events, their bytes and the values stored for them",
    items: [],
    documents: [`${DOCS}/dust/events.md#test-vector`],
    readers: ["test/private-sync/dust-events-vector.test.ts", "test/features/mod-dust-first-coins/records-vector.test.ts"],
    writers: [{ kind: "recorded", by: "Read-only queries of the Preprod and Mainnet databases, recorded in the file's source field and in test/ledger/fixtures/dust-events/" }],
    checked: "The values are computed again from the events' bytes by each vendored ledger package; the bytes are the chain's, taken from the record",
  },
  {
    folder: "dust-generation-path",
    about: "A generation tree's groups at three heights, a Night spent in a full group and one in the open group, and what a returning wallet reads again",
    items: [7],
    documents: [`${DOCS}/dust/generation-path.md#vectors`],
    readers: ["test/features/mod-dust-generation-paths/vectors.test.ts"],
    writers: [{ kind: "script", by: "npx tsx test/private-sync/vectors/dust-generation-path/write-vectors.ts" }],
    checked: "Written again in memory by its reader and compared byte for byte",
  },
  {
    folder: "dust-generations",
    about: "A test chain whose ledger changes from 8 to 9: per height, not-ready or the Dust manifest's canonical text",
    items: [],
    documents: [`${DOCS}/dust/era.md#test-vectors`],
    readers: ["test/private-sync/tables/module/era-vectors.test.ts"],
    writers: [{ kind: "write-mode", by: WRITE("test/private-sync/tables/module/era-vectors.test.ts") }],
    checked: SAME,
  },
  {
    folder: "dust-spends",
    about: "Spend-file chunks with their entries, the file and its index at each height of a test chain, a wallet's walk through it, and the file read from a chunk's start as a decoder takes or refuses it",
    items: [3, 6],
    documents: [`${DOCS}/dust/spend-file.md#test-vectors`],
    readers: ["test/private-sync/tables/dust-spends.test.ts", "test/features/mod-dust-spends/vectors.test.ts"],
    writers: [
      { kind: "recorded", by: "chunks.json: the proof of concept's own encoder, named in its source field" },
      { kind: "write-mode", by: `${WRITE("test/features/mod-dust-spends/vectors.test.ts")} (file.json, walk.json)` },
      { kind: "write-mode", by: `${WRITE("test/private-sync/tables/dust-spends.test.ts")} (ranges.json)` },
    ],
    checked: "Every chunk is encoded again by the code and compared byte for byte; the file and the walk are given again by the builder and the walk; the ranges are written again and compared, and each is decoded or refused again",
  },
  {
    folder: "file-etag",
    about: "A public file's etag for every file name of both modules: its genesis, era, bytes, content hash, the bytes hashed and the etag, and rows that differ from another in one field",
    items: [],
    documents: [`${DOCS}/common/public-files.md#vectors`],
    readers: ["test/private-sync/tables/files/etag.test.ts"],
    writers: [{ kind: "write-mode", by: WRITE("test/private-sync/tables/files/etag.test.ts") }],
    checked: `${SAME}; each row's bytes hashed are also written again field by field, apart from the server's function`,
  },
  {
    folder: "first-coins",
    about: "Real first coins and their records, a test era's map and change log at each height with a wallet's matches and change-log range, a record's row, and HTTP exchanges",
    items: [4],
    documents: [`${DOCS}/dust/first-coins.md#test-vectors`],
    readers: ["test/features/mod-dust-first-coins/vectors.test.ts", "test/features/mod-dust-first-coins/records-vector.test.ts"],
    writers: [
      { kind: "write-mode", by: WRITE("test/features/mod-dust-first-coins/vectors.test.ts") },
      { kind: "write-mode", by: `${WRITE("test/features/mod-dust-first-coins/records-vector.test.ts")} (records.json)` },
    ],
    checked: SAME,
  },
  {
    folder: "generations",
    about: "A start and 30 heights of a test chain: the names each height publishes, its manifest's canonical text, and each generation's topic message",
    items: [],
    documents: [`${DOCS}/common/generations.md`, `${DOCS}/common/generations-topic.md#the-message`],
    readers: ["test/private-sync/tables/module/vectors.test.ts"],
    writers: [{ kind: "write-mode", by: WRITE("test/private-sync/tables/module/vectors.test.ts") }],
    checked: SAME,
  },
  {
    folder: "ipir-sp",
    about: "A table of 2,048 rows at its build and after a block was added: the masks, one call's four answers at each step, and the rows they decode to",
    items: [8],
    documents: [`${DOCS}/ipir-sp/request-and-answer.md#the-vectors`],
    readers: ["test/private-sync/ipir-sp/vectors.test.ts", "native/ipir-sp/core/tests/vectors.rs"],
    writers: [{ kind: "rust-example", by: "cargo run --locked --release -p ipir-sp-core --example write_vectors (from native/ipir-sp/)" }],
    checked: "Written again, it gives the same bytes; the Rust test fails until the committed files equal them, and the default suite decodes them through the add-on and the WebAssembly",
  },
  {
    folder: "ipir-sp-client",
    about: "Requests built from listed randomness, and five tables with their masks, answers and the true cells of three rows each",
    items: [8],
    documents: [`${DOCS}/ipir-sp/wasm-client.md#test-vectors`],
    readers: ["test/private-sync/ipir-sp/client/vectors.ts", "native/ipir-sp/client/tests/vectors.rs"],
    writers: [{ kind: "rust-example", by: "cargo run --locked --release -p ipir-sp-client --example write_vectors (from native/ipir-sp/)" }],
    checked: "Written again, it gives the same bytes; the Rust test fails until the committed files equal them, and the client's tests check them through the WebAssembly",
  },
  {
    folder: "manifest",
    about:
      "The two Mainnet manifests, one at 50 million outputs and one whose first table holds a block of records more than the others, their derived values, the worked examples, what changed since a copy, manifests a client refuses, and the label each etag is of",
    items: [1],
    documents: [`${DOCS}/common/manifest.md#test-vectors`],
    readers: ["test/private-sync/tables/manifest-vectors.test.ts", "test/private-sync/tables/manifest-etags.test.ts", "test/private-sync/tables/manifests.ts", "test/private-sync/tables/derive.test.ts"],
    writers: [
      { kind: "recorded", by: "Values the table layer gives, recorded with the design's worked examples; the date pointers and the nullifier entries' and records' bytes written by hand" },
      { kind: "script", by: "npx tsx test/private-sync/vectors/manifest/write-etags.ts (every etag of the manifests, from the labels of etags.json)" },
    ],
    checked: "Every value the library can give is computed again by it and compared; the manifests are parsed and written again in the canonical form; every etag is computed again from the label etags.json gives it, and the script must write what is committed",
  },
  {
    folder: "merkle-path",
    about: "Two positions of Mainnet's Zswap tree, in a full group and in the open group: what a wallet is given and the path it computes",
    items: [7],
    documents: [`${DOCS}/common/merkle-path.md#vectors`],
    readers: ["test/private-sync/merkle/vectors.test.ts"],
    writers: [{ kind: "script", by: "npx tsx test/private-sync/vectors/merkle-path/write-vectors.ts" }],
    checked: "Written again by test/private-sync/vectors-writers.test.ts and compared byte for byte; its reader computes the group's root, the siblings and the root again with the ledger's hash",
  },
  {
    folder: "nullifier-file",
    about: "Nullifiers with their entries and 33-byte records, the file of their entries, and a wallet's coins with the positions each matches and where the records settle them",
    items: [],
    documents: [`${DOCS}/shielded/nullifier-file.md#vectors`, `${DOCS}/shielded/nullifier-record.md#vectors`],
    readers: ["test/private-sync/tables/nullifier-matches.test.ts"],
    writers: [{ kind: "write-mode", by: WRITE("test/private-sync/tables/nullifier-matches.test.ts") }],
    checked: SAME,
  },
  {
    folder: "output-ciphertext",
    about: "Real Preprod shielded outputs with their evidence kind and 224-byte ciphertext, one of them split into its point and elements",
    items: [],
    documents: [`${DOCS}/shielded/output-ciphertext.md#test-vector`],
    readers: ["test/private-sync/output-ciphertext-vector.test.ts"],
    writers: [{ kind: "recorded", by: "A read-only query of the Preprod database, recorded in the file's source field" }],
    checked: "Checked against the vendored ledger package's reading of each output's event; the ciphertexts are the chain's, taken from the record",
  },
  {
    folder: "parameters",
    about: "The parameters route's answer at real heights of Mainnet, Preview and Preprod, under ledger 9 and ledger 8",
    items: [],
    documents: [`${DOCS}/common/parameters.md#vectors`],
    readers: ["test/private-sync/parameters-vector.test.ts"],
    writers: [{ kind: "recorded", by: "Ledger states retained by synced databases (test/ledger/fixtures/ledger-parameters/chains.json), named in the file's source field" }],
    checked: "Each answer is computed again by the module's code from the whole parameters it holds; the parameters are the chain's, taken from the record",
  },
  {
    folder: "poseidon",
    about: "The Poseidon permutation of the ledger's hash of two elements (its shape, MDS matrix and round constants), hashes of pairs, whole permutations, and the scan's key and pads for a wallet of the scan's vector",
    items: [5],
    documents: [`${DOCS}/shielded/scan.md#test-vectors`],
    readers: ["test/private-sync/poseidon-vector.test.ts"],
    writers: [
      { kind: "recorded", by: "parameters.json from midnight-circuits 7.3.0 (src/hash/poseidon/constants/blstrs.rs), the version the vendored ledger pins, named in the file's source field" },
      { kind: "write-mode", by: `${WRITE("test/private-sync/poseidon-vector.test.ts")} (hashes.json)` },
    ],
    checked: "Its test builds a plain permutation from parameters.json alone; it and the vendored package's hash both give every output of hashes.json, which written again gives the same bytes",
  },
  {
    folder: "read-record",
    about: "Read records of a recorded tape's outputs and of a test chain's, two wallets' decryptions, and a table row with the record cut from it",
    items: [],
    documents: [`${DOCS}/shielded/read-record.md#test-vectors`],
    readers: ["test/private-sync/tables/read-record.test.ts", "test/features/mod-shielded-outputs/vectors.test.ts"],
    writers: [
      { kind: "recorded", by: "records.json's Preprod part from the outputs of commitments-file/preprod-0-10000.json and output-ciphertext/" },
      { kind: "write-mode", by: `${WRITE("test/features/mod-shielded-outputs/vectors.test.ts")} (the test chain's parts)` },
    ],
    checked: "The test chain draws its nonces and points at each build, so its parts are not the same bytes when written again: their readers check every record, pad and coin against the code from the inputs the files hold",
  },
  {
    folder: "setup-identifier",
    about: "For each of the 16 row counts: the bytes the setup identifier hashes, the identifier, the packing setup's identifier and the first query coefficients",
    items: [],
    documents: [`${DOCS}/ipir-sp/setup-identifier.md#test-vectors`],
    readers: ["native/ipir-sp/checks/tests/setup_identifier_vectors.rs", "native/ipir-sp/client/tests/requests.rs"],
    writers: [{ kind: "rust-example", by: "cargo run --locked --release -p ipir-sp-checks --example setup_identifier_vectors -- ../../test/private-sync/vectors/setup-identifier/identifiers.json (from native/ipir-sp/)" }],
    checked: "Written again, it gives the same bytes; the Rust test fails until the committed file equals them, and builds each hash input and draws the coefficients itself",
  },
  {
    folder: "shielded-path",
    about: "A ledger chain's shielded groups at two heights, with the path of a position in a full group and of one in the open group, and both groups read again at the later height as a refresh reads them",
    items: [7],
    documents: [`${DOCS}/shielded/path.md#vectors`],
    readers: ["test/features/mod-shielded-paths/vectors.test.ts"],
    writers: [{ kind: "script", by: "npx tsx test/private-sync/vectors/shielded-path/write-vectors.ts" }],
    checked: "Its coins are drawn afresh at each run, so it is not the same bytes when written again: its reader checks every record, sibling and root against the code from the inputs the file holds",
  },
  {
    folder: "table-follow",
    about: "The server's: tables followed block by block over a shielded and a Dust test chain, equal at every height to tables built whole",
    items: [],
    documents: [],
    readers: ["test/private-sync/tables/follow/vectors.test.ts"],
    writers: [{ kind: "write-mode", by: WRITE("test/private-sync/tables/follow/vectors.test.ts") }],
    checked: SAME,
  },
  {
    folder: "table-layout",
    about: "The profile's sizes, the shape rule and balanced tables, where records lie, and the four worked examples",
    items: [1],
    documents: [`${DOCS}/common/table-layout.md#test-vectors`],
    readers: ["test/private-sync/tables/vectors.test.ts"],
    writers: [{ kind: "recorded", by: "Values the table layer gives, recorded with the design's worked examples" }],
    checked: "Every value is computed again by the table layer and compared",
  },
  {
    folder: "window",
    about: "A start and 45 heights: the window at each latest height, and whether a call at sample heights is answered, height-gone or height-ahead",
    items: [],
    documents: [`${DOCS}/common/window.md#test-vectors`],
    readers: ["test/private-sync/tables/follow/window-vectors.test.ts"],
    writers: [{ kind: "write-mode", by: WRITE("test/private-sync/tables/follow/window-vectors.test.ts") }],
    checked: SAME,
  },
] satisfies VectorSet[]);

/** A file of the bundle: its path in its folder, its length and its SHA-256. */
export interface BundleFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

/** The files of a folder, recursively, sorted by path, at `root` (the repository by default). */
export function folderFiles(folder: string, root = REPOSITORY): BundleFile[] {
  const base = `${root}${VECTORS}/${folder}`;
  const paths = (readdirSync(base, { recursive: true }) as string[]).filter((p) => statSync(`${base}/${p}`).isFile()).sort();
  return paths.map((path) => {
    const bytes = readFileSync(`${base}/${path}`);
    return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
}

/** The folders of the bundle as they stand, sorted. */
export function bundleFolders(root = REPOSITORY): string[] {
  const base = `${root}${VECTORS}`;
  return readdirSync(base)
    .filter((name) => statSync(`${base}/${name}`).isDirectory())
    .sort();
}

/** The bundle's list: the items, then every folder with its set and its files. Throws when a folder has no set. */
export function bundleList(root = REPOSITORY): Record<string, unknown> {
  const folders = bundleFolders(root);
  const known = new Set(VECTOR_SETS.map((s) => s.folder));
  const missing = folders.filter((f) => !known.has(f));
  if (missing.length > 0) throw new Error(`no set describes the vectors folder(s) ${missing.join(", ")}: add them to VECTOR_SETS`);
  const gone = VECTOR_SETS.filter((s) => !folders.includes(s.folder)).map((s) => s.folder);
  if (gone.length > 0) throw new Error(`VECTOR_SETS names folder(s) that do not exist: ${gone.join(", ")}`);
  return {
    about:
      "The test vectors of UmbraDB's private sync: per folder of test/private-sync/vectors/, the item of the specification's list of vectors it serves, the pages that describe it, the files that read it, how it is written, and every file with its length and SHA-256. Written by scripts/private-sync/vectors-bundle.ts.",
    items: ITEMS.map((i) => ({
      item: i.item,
      words: i.words,
      folders: VECTOR_SETS.filter((s) => s.items.includes(i.item)).map((s) => s.folder),
    })),
    folders: VECTOR_SETS.map((s) => ({
      folder: s.folder,
      about: s.about,
      items: s.items,
      documents: s.documents,
      readers: s.readers,
      writers: s.writers,
      checked: s.checked,
      files: folderFiles(s.folder, root),
    })),
  };
}

/** The bundle's list as written: two-space JSON and a final newline. */
export function bundleJson(root = REPOSITORY): string {
  return `${JSON.stringify(bundleList(root), null, 2)}\n`;
}

const code = (s: string): string => `\`${s}\``;
const n = (x: number): string => String(x).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** A link from the bundle's page to a file of the repository (its anchor kept). */
const linkFromPage = (path: string, text = path.replace(/#.*$/, "").split("/").pop()!): string => `[${text}](../../../${path})`;

/** The bundle's page. */
export function bundlePage(root = REPOSITORY): string {
  const rows = VECTOR_SETS.map((s) => {
    const files = folderFiles(s.folder, root);
    const total = files.reduce((a, f) => a + f.bytes, 0);
    return [
      `[${code(s.folder)}](${s.folder}/)`,
      s.items.length === 0 ? "" : s.items.join(", "),
      s.about,
      s.documents.length === 0 ? "None: the server's" : s.documents.map((d) => linkFromPage(d)).join(", "),
      s.readers.map((r) => code(r)).join(", "),
      [...new Set(s.writers.map((w) => w.kind))].join(", "),
      `${files.length} (${n(total)} bytes)`,
    ];
  });
  const table = (head: readonly string[], body: readonly (readonly string[])[]): string =>
    [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...body.map((r) => `| ${r.join(" | ")} |`)].join("\n");
  const items = ITEMS.map((i) => [
    String(i.item),
    i.words,
    VECTOR_SETS.filter((s) => s.items.includes(i.item))
      .map((s) => `[${code(s.folder)}](${s.folder}/)`)
      .join(", "),
  ]);
  const files = VECTOR_SETS.reduce((a, s) => a + folderFiles(s.folder, root).length, 0);
  return `${[
    "# Test vectors",
    "",
    "The vectors of UmbraDB's private sync: files a client runs its own code against, each checked here by a test of",
    "the repository. They ship with the documents, in this repository; the npm package holds neither. This page and the",
    "bundle's list beside it, [`bundle.json`](bundle.json), are written by `node --import tsx scripts/private-sync/vectors-bundle.ts`",
    "from the folders and a table of the sets; `test/private-sync/vectors-bundle.test.ts` fails when either differs.",
    "",
    "## The list of vectors and where each is",
    "",
    "The specification's list of the vectors the documents come with, in its words:",
    "",
    table(["Item", "Vectors", "Folders"], items),
    "",
    "## The folders",
    "",
    `${VECTOR_SETS.length} folders, ${n(files)} files. \`bundle.json\` lists every file with its length and SHA-256, every writer's command or source, and how its readers check it.`,
    "",
    table(["Folder", "Item", "Holds", "Described in", "Read by", "Written by", "Files"], rows),
    "",
    "How a set is written:",
    "",
    "- `write-mode`: its test, run with `UMBRADB_WRITE_VECTORS=1`, writes it; run without, it computes the set again and compares.",
    "- `rust-example`: an example of a crate of `native/ipir-sp/` writes it; the crate's test fails until the committed files equal what it writes.",
    "- `script`: a script beside the files writes it, run by hand when the format changes.",
    "- `recorded`: values recorded from chain data or by hand, with the query or the source beside them or in a `source` field; a test computes again from the code everything the code can give.",
    "",
    "## Conventions",
    "",
    "- Bytes are lower-case hex unless a field says base64; integers that pass 2^53 are decimal strings.",
    `- An HTTP exchange (\`.txt\`) is in the text format of ${linkFromPage(`${DOCS}/common/binary-routes.md#vectors`, "binary-routes.md")}: the request as a client sends it, then the answer, its body after any chunked coding is undone.`,
    "- A range [a, b) holds a but not b, unless the file's description says the range is inclusive.",
    "- A `stream` field names the input a test generator draws its values from; the file's `about` or `description` names the generator.",
    "- Each JSON file says what it holds in its `about`, `description` or `source` field.",
  ].join("\n")}\n`;
}

/** Whether the committed list and page are what this script writes. */
export function bundleIsCurrent(root = REPOSITORY): boolean {
  return readFileSync(`${root}${BUNDLE_LIST}`, "utf8") === bundleJson(root) && readFileSync(`${root}${BUNDLE_PAGE}`, "utf8") === bundlePage(root);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) {
    if (!bundleIsCurrent()) {
      console.error(`${BUNDLE_LIST} or ${BUNDLE_PAGE} is stale: run node --import tsx scripts/private-sync/vectors-bundle.ts`);
      process.exit(1);
    }
  } else {
    writeFileSync(`${REPOSITORY}${BUNDLE_PAGE}`, bundlePage());
    writeFileSync(`${REPOSITORY}${BUNDLE_LIST}`, bundleJson());
  }
}
