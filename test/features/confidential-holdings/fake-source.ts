import { defineHoldingsSource, type Holding, HoldingsRefusal } from "../../../src/features/confidential-holdings/source.js";

/** A source whose credential is a string naming its account; each read counts up. */
export function fakeSource(name = "fake") {
  return defineHoldingsSource<string, { id: string; reads: number }>({
    name,
    parseCredential: (credential) => (typeof credential === "string" && credential !== "bad" ? credential : null),
    async open(id) {
      if (id === "missing") throw new HoldingsRefusal("not-found", "no-account", `no account ${id}`);
      return { id, reads: 0 };
    },
    async holdings(account, _read, height): Promise<Holding[]> {
      account.reads++;
      return [
        {
          asset: `${name}:${account.id}`,
          contract: "0x00",
          kind: "confidential",
          amount: height + BigInt(account.reads),
          confidence: "exact",
          parts: {},
          metadata: null,
        },
      ];
    },
  });
}
