import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The vector sets written by a script beside them, written again into a temporary folder and compared byte for byte
 * with the committed files: the Merkle path's (from Mainnet's Zswap tree) and the Dust commitment path's (from the
 * tests' Dust chain). The generation path's set is compared by its own reader; the shielded path's draws its coins
 * afresh at each run, so it is not the same bytes when written again, and its reader checks every value instead.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const VECTORS = path.join(ROOT, "test/private-sync/vectors");
const folders: string[] = [];
afterAll(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe.each(["merkle-path", "dust-commitment-path"])("the %s vectors, written again", (set) => {
  it("are the committed files, byte for byte", () => {
    const out = mkdtempSync(path.join(tmpdir(), `vectors-${set}-`));
    folders.push(out);
    const run = spawnSync("npx", ["tsx", path.join(VECTORS, set, "write-vectors.ts"), out], { cwd: ROOT, encoding: "utf8", timeout: 120_000 });
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    const written = readdirSync(out).sort();
    const committed = readdirSync(path.join(VECTORS, set))
      .filter((name) => name.endsWith(".json"))
      .sort();
    expect(written).toEqual(committed);
    for (const name of written) expect(readFileSync(path.join(out, name), "utf8"), name).toBe(readFileSync(path.join(VECTORS, set, name), "utf8"));
  }, 180_000);
});
