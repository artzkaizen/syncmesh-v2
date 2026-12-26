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

`measure` counts from the lines of all devices: the share delivered and within 30 seconds; the median,
the 95th percentile and the longest of the delays; the time until nobody uses the harmed link; bytes for
each delivery, and how many of them only measured; and whether all ended with the same.

**What to know before a number is used:**

- Phones have to be set to one time first. A delay is the difference between two clocks.
- Bytes are counted as they are handed to a link, before it encrypts and packs them.
- What a relay is sent and what it sends count both, because both go through the air. `createCounted`
  goes around the way the app dials its relay.

## A trial

```sh
bun run --cwd experiment trial                                  # two devices, every case once
bun run --cwd experiment trial -- --setting venue --runs 10     # thirty, ten situations
bun run --cwd experiment trial -- --setting venue --harm silent --ranking measured --seed 6
```

| `--setting` | Who, and what they have                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------- |
| `all`       | two devices beside each other with Bluetooth, a network and the relay, a change each twice a second |
| `event`     | thirty on 60 by 40 metres with all three; Bluetooth reaches 18 metres, a change every 5 s           |
| `wifi`      | two without the relay                                                                               |
| `relay`     | two without the network                                                                             |
| `venue`     | thirty without the relay                                                                            |

They write for 28 seconds. After 8, a link is harmed: `cut` ends it, `silent` lets everything on it vanish,
`worse` halves its speed every second. Whoever has all three `--loses` the `wifi`, the `internet`, or
`both` at once, as when the access point fails that both go through. The media are simulated, the rest is
the real client and, in a process of its own, the real relay.

A `--seed` is one situation: who stands where, and who writes when. Each is played in both rankings at the
same time, so they can be compared one by one. The records are in `experiment/.runs/`. `--jobs` is how many
run at once; a run of thirty needs about a processor core.

A busy computer makes all delays longer. So each run measures how late the computer is with what is due and
how much of its processor core it needs. One that was 150 ms late at the worst twentieth of the time, or
needed more than 85% of the core, is played again, three times at most, and then left out. That is decided
by the load alone, and never by what the run came to.
