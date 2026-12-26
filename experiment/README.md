# @syncmesh/experiment

Does a mesh that measures its links deliver more changes in time than one that always prefers the
medium stated to be fastest, and what does the measuring cost? What is needed to ask that: the two
rankings to choose from, a record of every change, and what is counted from it.

## The two rankings

`"~ranking": "measured" | "fixed"` on `createClient`. All else is the same code, so what differs
between two runs is the ranking.

- **`fixed`** goes by the speed a medium states. A link that is silent for 12.5 seconds is over; one
  that is slow is never noticed. This is what syncmesh did until December 2026.
- **`measured`** goes by how fast a link was just seen to be, less the share of what failed on it, and
  leaves a link that owes an answer.

## The record

`createChangeLog` reads the log a client keeps anyway, so the app under test is the one people use. One
line of JSON for each fact, with the time and the device:

| `kind`    | Says                                                                               |
| --------- | ---------------------------------------------------------------------------------- |
| `begun`   | which ranking, and which run                                                       |
| `written` | a change was made here, by its id                                                  |
| `applied` | it was taken in here, durable and visible                                          |
| `route`   | the changes for a neighbour go over another link now                               |
| `sent`    | once a second: bytes and frames over each link, and how many of them only measured |
| `link`    | a link came or ended, and why                                                      |
| `act`     | what the experiment did to a link                                                  |

`measure` counts from the lines of all devices: the share delivered and within 30 seconds, the median
and the 95th percentile of the delay, the time to switch, bytes for each delivery, and whether all ended
with the same.

**Phones have to be set to one time first.** A delay is the difference between two clocks. Bytes to a
relay are not counted yet: `sent` has the links to neighbours.

## A trial

```sh
bun run --cwd experiment trial
bun run --cwd experiment trial -- wifi silent measured 2
```

Two devices with two links write a change each twice a second for 28 seconds. After 8, the link they use
is cut, or falls silent, or halves its speed every second. The media are simulated, the rest is the real
client. The records are in `experiment/.runs/`.
