# Common: what both sync modules share

The pages of this folder hold for `mod-shielded` and `mod-dust` alike, in the order a client reads them. Five of
them are written by scripts from the code ([the index](../README.md#generated-pages)).

1. [binary-routes.md](binary-routes.md): how a client reads a file route by byte range with `If-Match`, and sends a
   query route's body; the headers every answer carries, UmbraDB's own errors, and the exchange format of the vectors.
2. [public-files.md](public-files.md): the public files of both modules, how each is written (append-only, its last
   chunk rewritten, changed in place), how a wallet reads a file's tail, the `etag` and how a wallet checks its copy
   against it, and what a returning wallet downloads of each.
3. [manifest.md](manifest.md) (generated): the manifest of each module, its fields and names, the canonical form,
   what a client refuses, every derivation rule, the worked examples, what changed since a wallet's copy, and the
   section that says once that every match of a prefix file is a candidate.
4. [generations.md](generations.md): a generation published at every height, the routes of a module, which names a
   manifest holds, the window as a manifest gives it, and what two servers serve alike.
5. [window.md](window.md): the heights a call or a masks read may name, what an answer at an earlier height is, the
   files at an earlier height, and what a wallet does when its height has left.
6. [refusals.md](refusals.md) (generated): every refusal of the query and masks routes, in the order a request is
   checked, with its status, header and body, and what a client does on each.
7. [table-layout.md](table-layout.md) (generated): the profile, how records lie in tables and column blocks, the
   shape rule, balanced tables, capacity and chunks.
8. [masks.md](masks.md) (generated): the masks route, which column blocks a wallet downloads at a sync, when it
   returns and to read where a coin was spent, and the order of the client's masks file.
9. [calls.md](calls.md) (generated): a call's route, body and answer, full and short calls and what each shows the
   server, the dummies, a call at a split, and the route's limit.
10. [date-map.md](date-map.md): the date map's format, a day's pointer, the step back at a first sync, and how a
    server writes it.
11. [generations-topic.md](generations-topic.md): how a wallet subscribes to the `generations` topic of both modules,
    the message, and what a wallet does after a gap.
12. [merkle-path.md](merkle-path.md): the three ledger trees, groups of 256 and their roots, how a path is assembled
    and checked, how long it stays valid, and how it is refreshed.
13. [parameters.md](parameters.md): the core's parameters route: how long a path stays valid, the Dust parameters,
    and the fee prices a transaction is priced with.
