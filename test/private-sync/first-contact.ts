import { createHash } from "node:crypto";

import { decodeDateMap } from "../../src/private-sync/tables/files/index.js";
import { blockMasksBytes, IPIR_SP_1, type Manifest, masksToDownload, parseManifest, type SyncModule } from "../../src/private-sync/tables/index.js";

/**
 * The first contact of `docs/private-sync/reaching-a-server.md`, as numbered requests to a base URL: both latest
 * manifests and the genesis check, the parameters route, a height's manifest, the date map read with `If-Match`, one
 * column block's masks, and the refusals of another genesis and of none. Each step checks the answer the page states;
 * the first that differs throws, naming its step. It reads a server as any client does, by `fetch`.
 */

/** What a client expects of the server: the chain's genesis, and for Preprod the Dust era's first height. */
export interface FirstContactExpect {
  /** 64 lower-case hex digits, without `0x`. */
  readonly genesis: string;
  readonly eraFirstHeight?: number;
}

/** One request of the sequence and its answer's status. */
export interface FirstContactStep {
  readonly step: string;
  readonly request: string;
  readonly status: number;
}

class StepFailed extends Error {}

/** Runs the sequence against `base`; resolves with every request made, or rejects naming the step that differs. */
export async function firstContact(base: string, expect: FirstContactExpect): Promise<FirstContactStep[]> {
  const steps: FirstContactStep[] = [];
  const root = base.replace(/\/+$/, "");
  const ask = async (step: string, method: "GET" | "POST", route: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${root}${route}`, { method, headers, ...(method === "POST" ? { body: new Uint8Array(0) } : {}) });
    const bytes = new Uint8Array(await response.arrayBuffer());
    steps.push({ step, request: `${method} ${route}`, status: response.status });
    return { status: response.status, headers: response.headers, bytes, text: () => Buffer.from(bytes).toString("utf8") };
  };
  const check = (step: string, ok: boolean, what: string): void => {
    if (!ok) throw new StepFailed(`first contact, step ${step}: ${what}`);
  };
  const chainHeaders = (step: string, headers: Headers): void => {
    check(step, headers.get("x-umbra-view") === "finalized", "X-Umbra-View is not finalized");
    check(step, /^\d+$/.test(headers.get("x-umbra-height") ?? ""), "no X-Umbra-Height");
    check(step, /^0x[0-9a-f]{64}$/.test(headers.get("x-umbra-hash") ?? ""), "no X-Umbra-Hash");
  };
  const other = `${expect.genesis[0] === "0" ? "1" : "0"}${expect.genesis.slice(1)}`;

  // 1 and 2: the latest manifests, the genesis check, and the era.
  const latest = async (step: string, module: SyncModule): Promise<Manifest> => {
    const got = await ask(step, "GET", `/${module}/manifest`);
    check(step, got.status === 200, `GET /${module}/manifest answered ${got.status}: ${got.text().slice(0, 200)}`);
    check(step, (got.headers.get("content-type") ?? "").startsWith("application/json"), "not application/json");
    check(step, got.headers.get("etag") === `"${createHash("sha256").update(got.bytes).digest("hex")}"`, "its ETag is not the SHA-256 of its bytes");
    chainHeaders(step, got.headers);
    let manifest: Manifest;
    try {
      manifest = parseManifest(module, got.text());
    } catch (error) {
      throw new StepFailed(`first contact, step ${step}: the manifest is refused: ${(error as Error).message}`);
    }
    check(step, manifest.profile.name === IPIR_SP_1.name, `profile ${manifest.profile.name}`);
    check(step, manifest.genesis === expect.genesis, `genesis ${manifest.genesis}, not ${expect.genesis}`);
    return manifest;
  };
  const shielded = await latest("1", "mod-shielded");
  const dust = await latest("2", "mod-dust");
  if (expect.eraFirstHeight !== undefined) check("2", dust.eraFirstHeight === expect.eraFirstHeight, `eraFirstHeight ${dust.eraFirstHeight}`);

  // 3: the parameters route.
  const parameters = await ask("3", "GET", "/core-ledger-parameters/v1/parameters");
  check("3", parameters.status === 200, `the parameters route answered ${parameters.status}: ${parameters.text().slice(0, 200)}`);
  const values = JSON.parse(parameters.text()) as Record<string, unknown>;
  for (const field of ["height", "globalTtl", "shieldedRootTtl", "dust", "feePrices", "parameters"]) check("3", field in values, `no ${field}`);

  // 4 to 9 for each module at its height; 10 is the same steps for mod-dust.
  const perModule = async (prefix: string, module: SyncModule, manifest: Manifest): Promise<void> => {
    const h = manifest.height;
    const step = (n: number): string => (prefix === "" ? String(n) : `10 (${n})`);
    const byHeight = await ask(step(4), "GET", `/${module}/${h}/manifest`);
    check(step(4), byHeight.status === 200, `GET /${module}/${h}/manifest answered ${byHeight.status}`);
    check(step(4), parseManifest(module, byHeight.text()).height === h, "another height's manifest");

    const dateMap = manifest.names["date-map"];
    check(step(5), dateMap !== undefined, "the manifest has no date-map");
    const read = await ask(step(5), "GET", `/${module}/file/date-map`, { "if-match": `"${dateMap!.etag}"` });
    check(step(5), read.status === 200, `the date map answered ${read.status}`);
    check(step(5), createHash("sha256").update(read.bytes).digest("hex") === dateMap!.etag, "its SHA-256 is not the manifest's etag");
    check(step(5), decodeDateMap(read.bytes).pointers.length === dateMap!.entries, "its days are not date-map.entries");

    const block = masksToDownload(manifest)[0];
    check(step(6), block !== undefined, "no name queried at a sync has a table holding records");
    const masks = await ask(step(6), "GET", `/${module}/${block!.route}?genesis=${expect.genesis}`);
    check(step(6), masks.status === 200, `the masks answered ${masks.status}`);
    check(step(6), masks.bytes.length === blockMasksBytes(manifest.profile), `the masks are ${masks.bytes.length} bytes`);
    check(step(6), masks.headers.get("etag") === null, "the masks carry an ETag");

    const refused = async (n: number, method: "GET" | "POST", route: string): Promise<void> => {
      const got = await ask(step(n), method, route);
      check(step(n), got.status === 410, `${method} ${route} answered ${got.status}, not 410`);
      const body = JSON.parse(got.text()) as { code?: string; latest?: unknown; manifest?: unknown };
      check(step(n), body.code === "chain-changed", `the code is ${body.code}`);
      check(step(n), typeof body.latest === "number" && typeof body.manifest === "string", "no latest or manifest");
      chainHeaders(step(n), got.headers);
    };
    await refused(7, "GET", `/${module}/${block!.route}?genesis=${other}`);
    await refused(8, "POST", `/${module}/${h}/query/${block!.name}?genesis=${other}`);

    const none = await ask(step(9), "GET", `/${module}/${block!.route}`);
    check(step(9), none.status === 400, `without genesis: ${none.status}, not 400`);
    check(step(9), (JSON.parse(none.text()) as { error?: { code?: string } }).error?.code === "invalid-request", "not invalid-request");
  };
  await perModule("", "mod-shielded", shielded);
  await perModule("10", "mod-dust", dust);
  return steps;
}
