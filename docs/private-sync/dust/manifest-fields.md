# The Dust fields of the manifest

The top fields `mod-dust`'s manifest has beside the fields every manifest has ([../common/manifest.md](../common/manifest.md),
"Fields"). They are the server's at the manifest's height.

| Field | Holds |
|---|---|
| `eraFirstHeight` | The first height of the ledger era served ([era.md](era.md)); never above `height` |
| `parameters` | The Dust parameters in force at the height, each a decimal string of a 64-bit unsigned integer: `nightDustRatio`, `generationDecayRate`, `dustGracePeriodSeconds` |
| `globalTtl` | The ledger parameter `global_ttl` in force at the height, in seconds |

- **`parameters`**: what a wallet needs to compute its Dust coins' values (a coin grows by `generationDecayRate`
  specks a second for each star of its backing Night, up to `nightDustRatio` specks a star) and to declare a spend's
  time, which the ledger accepts within `dustGracePeriodSeconds` of the time of the block that holds the spend: the
  limit that binds a Dust spend's declared time ([../common/parameters.md](../common/parameters.md), "What the Dust
  parameters are for").
- **`globalTtl`**: how long a Dust path's root stays accepted. A Dust spend is checked against the Dust roots of the
  last `global_ttl` seconds, so a path read at the manifest's height can be used until a block more than `globalTtl`
  seconds after its `blockTime`; an older path is read again ([../common/parameters.md](../common/parameters.md),
  "What `shieldedRootTtl` and `globalTtl` mean for a path"). It is 1,209,600 s (14 days) on Mainnet, Preprod and
  Preview.
- The parameters change only by governance, at a height; the manifest of that height and every later one carries the
  new values. The fee prices and the other ledger parameters are not in the manifest: read them from the parameters
  route ([../common/parameters.md](../common/parameters.md), "The route").
