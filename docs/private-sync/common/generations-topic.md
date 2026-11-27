# The `generations` topic

How a connected wallet hears of each generation a sync module publishes ([generations.md](generations.md)), through
the module API's topics. The server's side is `src/private-sync/tables/module/topic.ts`.

## Subscribing

Each sync module declares one topic, `generations`, served as `mod-shielded.generations` and `mod-dust.generations`.
A wallet opens one WebSocket to the module API and subscribes to both:

```json
{ "type": "subscribe", "topics": ["mod-shielded.generations", "mod-dust.generations"] }
```

It is answered `{ "type": "subscribed", "topics": [...], "height": c }`, and then gets one frame per height the
indexer commits after c, empty ones too, in order:

```json
{ "type": "height", "height": "3605001", "hash": "0x…", "messages": [
  { "topic": "mod-shielded.generations", "value": { "height": 3605000, "entries": { "commitments": "…", "nullifiers": "" } } }
] }
```

## The message

One message per generation published: `{ height, entries }`.

| Field | Holds |
|---|---|
| `height` | The height whose generation was published |
| `entries` | Per name of a file a wallet keeps current, the bytes that height added to it, as lower-case hex in the form the file's document gives; empty when the height added none |

- **Which names** `entries` holds is each module's, written in its own documents (`mod-shielded`'s in
  [../shielded/generations-topic.md](../shielded/generations-topic.md)). A name absent from the manifest of that height
  is not in its message.
- **Every height published has its message**, one that added nothing with every name's bytes empty.
- **The frame it arrives in**: a generation is published after its block is stored, and a module emits only while
  the indexer writes a later block, so a generation's message arrives in a later frame than its block's: the next
  one, when the module keeps up, about one block later. Several generations published between two frames arrive
  together, in order. The height a module starts at has no message: a wallet reads its files then.
- **A message is sent once a frame carries it and commits**: when the indexer's write of a block fails and is made
  again, the messages it would have carried come in the frame that commits.
- **Every subscriber gets the same bytes** for the same topics: a message names no wallet, and depends on the chain
  alone.

## What a wallet does

- **Connected**: it appends each message's bytes to the files it holds, checks them against the next manifest's
  `etag` when it reads one, and can query the tables at the message's `height` at once.
- **After a gap** (a frame whose `height` is not the one after the last, a message whose `height` is not the one after
  the last it applied, or a reconnect): nothing is replayed. It reads the latest manifest and catches up through the
  routes ([generations.md](generations.md), "What a wallet reads").
- A subscriber that falls more than 1 MiB behind is disconnected by the server; it catches up the same way.
