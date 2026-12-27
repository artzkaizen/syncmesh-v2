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

`apart` are two with nothing but the relay, and `beside` two with nothing but Bluetooth. A crowd is as many as
`--size` says. `split` is a crowd of which each half is on a network of its own, with no relay.

`--loses storm` takes one medium after the other away for 15 seconds, five seconds apart.

They write for 28 seconds. After 8, a link is harmed. Whoever has all three `--loses` the `wifi`, the
`internet`, `both` at once, as when the access point fails that both go through, `bluetooth`, or `every` one.
The media are simulated, the rest is the real client and, in a process of its own, the real relay.

| `--harm`   | What becomes of the link                                                        |
| ---------- | ------------------------------------------------------------------------------- |
| `cut`      | it ends, and says so                                                            |
| `silent`   | everything on it vanishes                                                       |
| `worse`    | half as fast every second                                                       |
| `slow`     | 4 KB a second, and stays so                                                     |
| `oneway`   | what half of them send on it is lost; a new connection works                    |
| `stalls`   | one in twenty of what is sent waits for up to 1.5 seconds                       |
| `flaps`    | nothing for three seconds, then all that waited, for three more, and so on      |
| `returns`  | gone for 15 seconds; what was open is dead after, and a new connection works    |
| `lags`     | everything takes half a second longer                                           |
| `restarts` | the relay ends and starts again after 3 seconds, with its log; `wiped`, without |
| `none`     | nothing                                                                         |

| `--situation` | What they do meanwhile                                          |
| ------------- | --------------------------------------------------------------- |
| `calm`        | write                                                           |
| `away`        | a third is out of reach of everybody for 14 seconds, and writes |
| `late`        | a third joins after 19 seconds, with nothing                    |
| `restart`     | a third closes the app and starts it again                      |
| `burst`       | everybody writes 20 changes at once                             |
| `large`       | every fourth change is 10 KB                                    |
| `edits`       | all change the same five rows                                   |
| `clocks`      | their clocks differ by up to four minutes                       |
| `pauses`      | the system stops the apps for 1.5 of every 4 seconds            |
| `walk`        | they walk, and Bluetooth reaches others all the time            |
| `mixed`       | a third has only Bluetooth, a third no internet                 |
| `sparse`      | they write seldom, so a link dies while nothing goes over it    |
| `heavy`       | a third joins late where there are 1500 rows already            |
| `huge`        | every eighth change is 150 KB                                   |

A run says as well how long whoever was away took to catch up, and whether all apps show the same rows at the
end, which is more than having the same changes.

A `--seed` is one situation: who stands where, and who writes when. Each is played in both rankings at the
same time, so they can be compared one by one. The records are in `experiment/.runs/`. `--jobs` is how many
run at once; a run of thirty needs about a processor core.

A busy computer makes all delays longer. So each run measures how late the computer is with what is due and
how much of its processor core it needs. One that was 40 ms late at the worst twentieth of the time, or
needed more than 85% of the core, is played again, three times at most, and then left out. That is decided
by the load alone, and never by what the run came to.

## On phones

The same run on real phones on cables, or on emulators: the app is `apps/radio-bench`, and this is the
computer's side.

```sh
bun run --cwd experiment phones -- --harm silent --runs 3
bun run --cwd experiment phones -- --phone R58N… --phone R3CT… --host 192.168.1.20 --harm cut
```

For each run it starts a relay on this computer, clears the app on every phone, reads how far each
phone's clock is from this computer's, and opens the app with a link that says what to do: its name, the
ranking, where the relay is, and when to begin. Each phone writes a note twice a second for 28 seconds and
records as a simulated device does, on this computer's clock. After 8 seconds a link is harmed: `silent`
freezes the relay, `cut` ends it, `bluetooth` switches the first phone's off. What the phones recorded is
read from their logs and counted by the same `measure`.

**What to know:**

- A phone's clock is read over the cable several times, and the fastest answer is kept. On emulators that is
  within a millisecond or two, which the run says.
- Two emulators reach each other over Bluetooth and reach the relay, and not each other over a network. So a
  run on emulators has two links, and says nothing about the two rankings: those differ where a phone has two
  links to another phone.
- The first run after the app was installed is slow, while the phone still compiles it.
- Real phones reach the relay at this computer's address on their network, given as `--host`.
