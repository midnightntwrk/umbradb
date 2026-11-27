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
- **`globalTtl`**: how long the ledger keeps each Dust tree's past roots, and the longest an intent may live
  ([../common/parameters.md](../common/parameters.md)). It is 1,209,600 s (14 days) on Mainnet, Preprod and Preview.
  It is not how long a Dust path stays usable: the ledger checks a Dust spend against each tree's root in force at
  the time the spend declares, and that time may be at most `dustGracePeriodSeconds` before the block that holds the
  spend. So a spend built from the paths of the manifest's height declares a time at or after its `blockTime` and
  before the next height that changed a root; past the grace period the paths are read again at a newer height. The
  grace period (10,800 s on those networks) binds long before `globalTtl` does.
- The parameters change only by governance, at a height; the manifest of that height and every later one carries the
  new values. The fee prices and the other ledger parameters are not in the manifest: read them from the parameters
  route ([../common/parameters.md](../common/parameters.md), "The route").
