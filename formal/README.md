# @syncmesh/formal

Some of syncmesh has to be right in every order in which things can happen: a message lost here, a
timer that fires there, an answer that comes late. A test plays a few such orders. A model checker
plays all of them, for a small case.

The models are TypeScript, checked by [tla-ts](https://github.com/aidenybai/tla-ts), which turns
them into TLA+ and searches every state they can reach.

```sh
vp run --filter @syncmesh/formal check
```

| Model                   | Asks                                                                               | Runs the real code of             | States |
| ----------------------- | ---------------------------------------------------------------------------------- | --------------------------------- | ------ |
| `delivery.tla.ts`       | Does every change arrive, in order and once, over links that lose and reorder?     | none: it mirrors the session      | 3,635  |
| `link-choice.tla.ts`    | Do changes end up going over a link that works, and is a good one used again?      | none: it mirrors the measured way | 71,448 |
| `relay-liveness.tla.ts` | Is a write that the relay never got noticed, and does a slow link still get there? | `packages/relay/src/owed.ts`      | 96,564 |

Each file says at its top which code it mirrors, and what it assumes.

## What they found

- **A lost write could go unseen** (`relay-liveness`). The device counted the writes the relay had not
  acknowledged. An acknowledgement that came late was counted for the wrong write, and a write lost
  right after it was never noticed. Each write is followed by its id now.
- **A slow network was hung up on in the middle of each try** (`relay-liveness`, `WAITS_LONGER`). The
  question whether the relay is there waits behind a large write, and how slow a network is nobody
  knows. The device gave up, dialled, sent the write again and gave up again. After a link that was
  ended for no answer the next one waits twice as long now.
- **A link that answers slowly was never known to work** (`link-choice`, `ACCEPTS_LATE`). A link whose
  answers take longer than the first wait of 0.4 seconds had each answer come to a question that was
  given up already. It was asked again every 0.4 seconds, for good. An answer to an earlier question
  counts now.
- **A question could stay open for good** (`link-choice`, `ASKS_AGAIN`). What comes in over a link holds
  up the wait for an answer. Where the question itself was lost and the peer kept sending, nobody asked
  again, and a link that had become good was avoided for good.
- The fault found the day before by playing thirty phones, a new link on a dying network that was never
  left, is the third switch (`JUDGES_UNANSWERED`).

Set one of the three switches at the top of `link-choice.tla.ts` to `false` and the check fails, with
the steps that lead there.

## What a pass does not say

- **Small cases only.** Three changes, two links, three writes. A fault that needs more is not found.
  `relay-liveness` takes seven minutes, because it runs code and does not only read a model.
- **A model is not the code**, but for `relay-liveness`. The other two were written by reading the code,
  and are right only as far as that reading is. The tests beside the code check the same rules on the
  code itself (`late-answers.test.ts`, `unanswered.test.ts`).
- **Time is not in them.** A timer that may fire is a step that may happen. So they say that something
  happens in the end, and never how soon. How soon is what `experiment/` measures.
- **Not modelled:** the way down from the relay, where it says a large frame before it sends it, and a link that
  is at work on a part of a frame. Both have tests on the code.
- **Only the rules written down are checked.** They are the functions at the end of each file.
