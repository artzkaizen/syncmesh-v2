# Transports: an array anybody can add to, and nobody has to describe

Status, 2026-12-25. **Built:** all of it, except what "Not known" and "Open" name below: the array with
our radios and your own, a job for each radio, moving from Bluetooth to Wi-Fi and to a hotspot, one
short message for a note, the battery setting, the Android background service, an announcement that
changes, and a bench that measures what a radio costs. **Run on:** two Android phones in the emulator,
over its Bluetooth ("What running it found"). **Not run on:** any real phone, and any iPhone. `url` is
still called `url`.

It replaces D-19 of `api-redesign.md`
(`nearby: true`) and goes back to D12: "SyncMesh does not ship radios; it ships a contract
anything can implement."

## The rule

1. **You pass transports in an array.** Ours, or your own.
2. **A transport passes on what the device says about it, while it runs.** It never states an
   opinion. There is no field for speed, power or cost, so nobody can type a wrong one.
3. **The client checks everything it can, by measuring what it really sends.**

## The API

```ts
import { ble, awdl, wifiAware, lan, hotspot } from "syncmesh/transports";

const client = createClient({
  schema,
  procedures,
  url: "https://myapp.com/sync",
  transports: [ble(), awdl(), wifiAware(), lan(), hotspot(), zigbee(stick)],
  battery: "balanced",
});

client.transports.status.get();    // { state: "on", message: "…" }
await client.transports.request(); // asks the phone's owner, from a tap
client.battery.set("save");
```

Writing one:

```ts
import { createTransport } from "syncmesh/transports";

export const zigbee = (stick: ZigbeeStick) =>
  createTransport({
    name: "zigbee",
    open: (medium) => {
      stick.onDevice((device) => {
        const link = medium.link({ send: (frame) => device.write(frame) });
        device.onData(link.received);
        device.onGone(link.closed);
        // straight from the chip, each time it has something new
        device.onQuality((q) => link.report({ signal: q.rssi, capacity: q.bitrate }));
      });
      return () => stick.close();
    },
  });
```

That is a whole transport. The library cuts messages to size, repeats what was lost, encrypts,
decides who connects to whom, and picks the link.

Two things to keep: a device that announces itself again is handed to `found` each time, and
`close` in `medium.link({ send, close })` says that the library is done with that device, so a
transport that keeps links in a map takes it out there.

Three things more, for radios that need them:

```ts
open: (medium) => {
  // the radio has to announce itself, and somebody has to connect
  radio.advertise(medium.announcement);
  radio.onHeard((device) => medium.found(device.bytes, () => radio.connect(device.id)));

  // the channel is a socket: bytes arrive in order and none is lost
  socket.onOpen((s) => medium.link({ send: s.write, stream: true }));
},
// it can only be reached after somebody says how (see "Found on one, moved to another")
host: async () => ({ invitation, close }),
join: async (invitation) => { ... },
// the phone shows its owner a question each time, as before it joins a hotspot
asksOwner: true,
```

And one for the battery, which any radio that searches should have:

```ts
medium.onSearch((how) => {
  if (how === "off") return radio.stopScan();
  radio.scan(how === "wait" ? "lowPower" : "fast");
});
```

`report` takes facts, each optional: `capacity`, `delay`, `signal`, `packetBytes`, `metered`,
`suspended`. Each does something: the first two are where measuring begins, a falling signal has
the link checked early, a metered link is used only while no free one is there, and a suspended one
not at all. A transport that reports nothing still works: it is measured.

`report` is a call and not a property on purpose. Android's own documentation says a capability
that was read once "can go stale immediately" and tells apps to register a callback. A figure
also ages: one that is not repeated counts for less and less against what is measured.

## Who knows what

| Fact | Who says it | Can the client check it? |
| --- | --- | --- |
| Speed, delay, failures | The client, from its own traffic | It is the check |
| Live speed and delay between frames | The device: `WAPerformanceReport` on iOS, `getLinkUpstreamBandwidthKbps` on Android | Yes. It learns how far off the figure is and corrects it |
| Signal | The device: `readRemoteRssi`, a Zigbee chip's LQI | Partly. It only says a link is getting weaker |
| Bytes cost money | The system: `isExpensive`, `NET_CAPABILITY_NOT_METERED` | **No** |
| Charging, battery saver | The phone, once, and not any transport | No need |
| Power a radio uses | Nobody types it. The library knows the common radios, and counts how long each is on the air | Partly |

## Who does what

| Radio | Its job |
| --- | --- |
| `ble()` | Waits all day, as cheaply as the phone can. Carries notes. Finds everybody |
| `lan()` | Waits where both are on one network, which is up anyway. Carries everything |
| `awdl()`, `wifiAware()` | Off. Switched on, on both phones, for something big, and off after it. Apple's and Android's |
| `hotspot()` | Off. The last thing tried, and only for a file a person waits for |
| Your own | Off until something needs it, unless the bench measured that it waits cheaply |

The rules of a dear radio, one at a time and for one phone at a time:

1. It is worth it when what waits takes twice as long without it as it takes to come up.
2. The phone that waits asks the one that has the file. That one opens, where a radio has to be opened,
   so that the question its phone asks reaches the person who waits.
3. A phone that cannot, or whose owner does not see it, says so at once. Then the first one opens it.
4. A radio that asks its owner is used only while a person looks at the file, with the app open on
   both phones, and only where no other radio can do it.
5. One that did not come up is left alone with that phone for a minute, then two, up to an hour.

Meanwhile a file a person waits for already comes over Bluetooth, and goes on over the faster radio
from the byte where it is. One that nobody waits for keeps, if it is over 1 MB, until there is a
faster link.

## What running it found

Two Android 15 phones in the emulator, whose Bluetooth reaches each other. Before, every part had passed
its tests, and nothing had ever run together on a phone. **Bluetooth on Android could not have worked,
for five reasons, each enough:**

| What was wrong | Where |
| --- | --- |
| The package on npm lacks `expo-module.config.json`, so no app ever had the module in it, on either platform | `rn-ble` |
| It did not compile with the Expo of today | `rn-ble` |
| Its announcement was 47 bytes where 31 fit, so Android refused it. It would also have renamed the phone | `rn-ble` |
| `null` for "no name" stopped every sighting | `@syncmesh/ble` |
| A wake while the radio was opening made it listen twice, and dial twice at once | `@syncmesh/ble` |

And beside those: a message that came quickly after another took its place; a stop during a start was
lost and it announced for ever; a phone that left stayed on the list; the status made a new object at
each reading, which ends a React screen; "who is in reach" was one change behind; Bluetooth off at the
start lost the radio; joining a hotspot asked the owner of a phone that wanted nothing.

**Then three phones, and rougher.** Apps killed, Bluetooth switched off and on, apps put behind others, in a
random order, while notes are written. That found what two calm phones had not:

| What was wrong | What it does now |
| --- | --- |
| Android keeps a killed app's connections. Nobody could dial that phone until the other side let go | An app that starts hangs up on whoever was connected before it, and refuses a write from a device it does not know |
| A message of 514 bytes, where Android takes 512, ended the link whenever the dialled phone sent something big | 512 at most, and a refused message holds up none behind it |
| A dial that timed out was kept, and each later one waited for it for ever | It is forgotten |
| **Android's own Bluetooth stops dialling at all**, until it is switched off and on, where a dial is called off and another begins in the same instant, or the scan is changed during a dial | One thing at a time for the radio, and a second of rest after a dial that failed |
| Each change of the announcement gives the phone a new address, and whoever dials the old one dials nobody | One announcement, four times a second. Only the listening gets harder or lighter |
| Bluetooth lost its job while it was off, and stayed silent when it was on again | It keeps it |
| A failed dial said nothing | The log says each link that opens, ends or fails, and why |

What it does now, there:

| | |
| --- | --- |
| Phones that open the app find each other and are linked after | 1 to 3 s |
| A note arrives | in the same second, also during a file, and with the phone locked, asleep and the app behind others |
| An app is killed and opened again | linked to both others after 0.3 to 2.2 s, once 8 s |
| Ten random disturbances in 50 s, three different orders | all three phones hold the same notes at once, nothing lost, no crash |
| 3 MB over Bluetooth alone | about 95 s. 92 s with the sender killed and the receiver's Bluetooth off on the way: it goes on where it was |

An emulator says nothing about range, real speed or battery, has no Wi-Fi between two phones, and there
is none for the iPhone. The fixes to `rn-ble` are in this repo as a patch (`patches/`): **an app that
installs `syncmesh` gets them only when that package is published again.**

## A protocol written in native code

The five things a radio does are the same in every language: **heard a device, connect, send bytes,
bytes came in, gone**. So native code carries only those, and the rest stays in one place.

| The radio is written in | How it reaches the app |
| --- | --- |
| Swift or Kotlin | A native module (Expo). Bytes cross as `Uint8Array`, with no base64. Ours for iPhone Wi-Fi is written this way |
| Rust or C, called from the app | C functions, or bindings made by [UniFFI](https://mozilla.github.io/uniffi-rs/latest/foreign_traits.html) for React Native |
| Rust, and the whole device is Rust | The trait `PeerMedium` in `crates/syncmesh-client`: `read`, `write`, `close` |
| Swift or Kotlin, under a Rust device | UniFFI "foreign traits": the phone's code implements the Rust trait |

**Proved here.** `plan/tool/demo-radio` is a small driver in Rust with its own thread and five C
functions. `rust-radio.test.ts` runs two whole clients over it with one packet in five lost.

Three rules came out of it:

1. **Take everything that came in with one call**, and not one call per packet.
2. **`send` returns at once.** When the radio is full it says no, and the library sends it again.
3. **The native side holds what arrives until somebody reads.** Otherwise the first message, the
   handshake, is lost.

Two gaps: Rust's `PeerMedium` has no `found` and no `report` yet, so a Rust device cannot use the
same radio driver without extra code. And the React Native bindings for Rust have an
[open report](https://github.com/jhugman/uniffi-bindgen-react-native/issues/548) of crashes when a
background thread calls into JavaScript during a reload.

## Noise

There are three kinds, and each has another answer.

**1. Packets get lost in the air.** Bluetooth already checks each packet, sends a bad one again and
jumps between channels, and avoids bad ones. An app cannot do that better.
([study](https://arxiv.org/abs/2112.03046)) What we must do is repair what is still lost, on radios
that repair nothing.

Today a message is cut into pieces, and if one piece is lost, the whole message is. A 64 KB message
on Bluetooth is 364 pieces. With 1% lost, 97 of 100 such messages never arrive. The new layer
(`packet-link.ts`) sends only the missing pieces again.

**A lost packet must not slow us down.** TCP slows down at each loss, because on the internet a
loss means a full line. On a radio it is mostly noise. The same layer with both rules, 2 MB at
4 Mbit/s:

| Packets lost | Slows down at each loss | Goes by what arrives | Best possible |
| --- | --- | --- | --- |
| none | 4.3 s | 4.2 s | 4.1 s |
| 1% | 12.1 s | 4.4 s | 4.1 s |
| 5% | 32.4 s | 4.5 s | 4.3 s |
| 20% | not done after 40 s | 5.4 s | 5.1 s |
| 40% | not done after 40 s | 10.0 s | 6.8 s |

One run each. A small note written during it took about 0.1 s, and 1.2 s at 40%.

**2. The signal reading jumps.** A phone that does not move reads 1.3 to 5.8 dB up and down
([one of the measurements](https://pmc.ncbi.nlm.nih.gov/articles/PMC5461075/)). Two devices 3 dB
apart, ten readings a second (`plan/tool/transport-decisions.ts`):

| Reading | Changes its mind | Notices somebody walking away |
| --- | --- | --- |
| As it comes | 252 times a minute | after 0.2 s |
| Averaged | 4 times a minute | after 3.2 s |
| Averaged, and only on a 6 dB difference | never | after 9.3 s |

So signal is never what moves traffic. It is averaged, it helps to pick a neighbour, and a falling
one is a reason to ask the link a question early. The answer to that question decides.

**3. A crowded room.** Many strangers advertise. The scan asks only for our service, and a device
with another partition tag is ignored before anybody connects. Both are built.

## How a mesh forms

It is a real mesh, and no DHT. A DHT such as Kademlia answers "which of a million machines holds this
key?" Here everybody in a partition holds all of that partition, so there is nothing to look up: the
question is only how a note reaches everybody with few messages.

1. **Few links each.** A phone keeps 3 or 4 on Bluetooth, and up to 8 on one Wi-Fi, of all it hears.
2. **It says how it stands**, in its announcement: it looks for links, it has room, or it is full. Only
   one that looks for links dials. One with no link at all may ask one that is full, which then lets go of
   somebody. One that has no place says so in a tiny message.
3. **Notes hop.** A phone tells its neighbours how far it is. One that lacks something asks the first
   neighbour that has it, and another one after a second. So a note crosses to each phone once, and also
   reaches phones that are far out of range of who wrote it. Each note is signed by its writer, so nobody on
   the way can change it.
4. **All radios of a phone share one view of who is around.** Somebody it is linked to over Wi-Fi is not
   dialled over Bluetooth too, but for one spare link: when the Wi-Fi goes, that one is there already.
   A radio an app adds with `createTransport` is held to 8 links and does the same.
5. **Two crowds that are apart find each other.** Each mesh has a small mark, which every phone in it takes
   over from its neighbours and says in its announcement. A phone that hears another mark links to it, and
   the two are one. Without that, 46% of an office on two Wi-Fis never heard of the rest, in the
   simulation. With it, none.
6. **Who comes and goes.** A link that is silent is closed and its place is free. A phone that leaves says
   so. One that comes back says how far it was, and gets what is after that and nothing else.
7. **Whose turn it is ends after 10 seconds.** Of two phones one is to dial, so that they do not both. One
   that has had nobody for that long dials anyway: the other may not be able to.
8. **Access records are asked for too.** Two phones that meet mention whose records they have, and send
   only those the other one lacks.
9. **There is no leader**, no server and no list of who is linked to whom.

**How many belong to a partition?** Nothing sets a limit. What grows: every phone keeps one access record of
some 420 bytes for each member, and one position of 38 bytes for each who ever wrote.

Whole clients in one process, real encryption and databases, simulated radios
(`packages/syncmesh/src/__tests__/crowd.ts`):

| | Before | Now |
| --- | --- | --- |
| 20 phones in a room, 5 s with nothing to do | 2,858 dials, 58 MB | 0 dials, 5 KB |
| 50 phones, a note from each | 40 MB | 0.75 MB |
| 100 phones, a note from each | 26 MB, 35 s | 2.6 MB, 7 s |
| 100 phones, one note reaches all | not tried | 0.2 s, 53 KB in all |
| 100 phones meet for the first time | 17 MB | 2.9 MB in all, 29 KB for each phone |
| 100 devices on one Wi-Fi, one note | about 9,900 messages, each linked to 99 | 922 messages, each linked to 8 |

Of the 2.6 MB, 1.8 are the notes: 100 of them, each sent once to each of 100 phones. Access records that
go together are packed, which takes 43% off them, and a device both ends know goes by the first 6 bytes of
its name. Notes are not packed: beside a text that somebody else chooses, the length of a packed one tells
something of what it says. One laptop core does the work of all, so times from 100 up say more about it
than about phones.

**What grows with the crowd.** `plan/tool/crowd-laws.ts` moves people about and lets links form and break.
At the same density a larger crowd costs a phone nearly the same, and only the way gets longer:

| People | 95% have a note after | Links each | Dials a minute, each |
| --- | --- | --- | --- |
| 50 | 0.6 s | 3.4 | 1.0 |
| 200 | 0.9 s | 3.6 | 1.2 |
| 800 | 1.2 s | 3.5 | 1.6 |
| 3,200 | 2.1 s | 3.5 | 1.8 |

**Open.** An access record is 420 bytes, and every member holds everybody's, so a partition of 10,000 is
4 MB on each phone before the first note. The Rust peer still says its whole position each time. What a
crowded air does to real Bluetooth, where the packets of a hundred phones collide, is in no number here.

## A phone with much to hand over

One with 5,000 notes meets one with none, over Bluetooth at 34 KB a second:

| | Before | Now |
| --- | --- | --- |
| The first notes are there after | 2 s | 0.5 s, the 30 newest first |
| All of them | 80 s, 35 of them waiting for a timer | 41 s |
| A note written meanwhile arrives after | 72 s | under 1 s |
| Out of reach for 4 s in the middle | 42 s until it goes on | 5 s |
| Wi-Fi comes up in the middle | nothing for 85 s | done 3 s later |
| Wi-Fi ends in the middle and says nothing | not tried | Bluetooth goes on after 1 to 2 s |
| Three neighbours that all have them | three times the traffic | 1.7 times |

It gave the radio everything at once. What was written meanwhile, a link that was lost and a better one that
came up then waited for all of it.

1. **A part at a time.** As much is under way as the links were just seen to confirm in 0.8 seconds, and the
   next part leaves as it is confirmed. Each part takes the best link there is at that moment.
2. **What is new goes ahead.** A note may come before the ones it follows. It is shown at once, and the gap
   closes as the others come.
3. **The newest first.** Of a long run its last 30 lead, and then it comes from the start.
4. **A long run is asked for by its author, of one neighbour.** Another one is asked where nothing came for a
   second.
5. **A new link starts small.** After a change no more than 16 KB are under way, and then it grows.
6. **Many notes switch a fast radio on**, as a big file does, by the same rule: where waiting takes twice as
   long as that radio takes to come up, or six times with the battery spared.

**So how long does somebody wait?** For what they look at, about a second. For the rest, some 100 bytes a
note as it is sent: 10,000 notes take about a minute and a half over Bluetooth and a few seconds over Wi-Fi.
A file goes on from the byte where it was, over whatever link there is.

**Open.** Each note crosses the air with its history: a row that was changed fifty times is sent as fifty
changes, where its state would do. The way to a server has its own code and was not measured for this. The
Rust peer reads none of it and is sent things as before.

## Measured against fixed

Both ways to rank links are in the same build, to be compared (`experiment/`). The media are simulated. After
8 seconds the network is harmed, and what is left is Bluetooth.

**Two devices beside each other**, a change each twice a second, five runs:

| The network | Ranking | In 30 s | 95% of the changes within | Goes over Bluetooth after |
| --- | --- | --- | --- | --- |
| is cut and says so | fixed | 100% | 0.01 s | at once |
| | measured | 100% | 0.01 s | at once |
| dies and says nothing | fixed | 100% | 11.7 s | 12.6 s |
| | measured | 100% | 0.01 s | 0.5 s |
| halves its speed every second | fixed | 87.5% | 32 s | 48 s |
| | measured | 100% | 0.07 s | 10.5 s |

**Thirty on 60 by 40 metres**, Bluetooth reaches 18, ten situations, each in both rankings. The middle run, and
the worst in brackets:

| The network | Ranking | 95% of the changes within | The slowest change | All hold the same at the end |
| --- | --- | --- | --- | --- |
| is cut and says so | fixed | 0.27 s (0.40) | 1.4 s (3.4) | 10 of 10 |
| | measured | 0.28 s (0.73) | 1.3 s (2.7) | 10 of 10 |
| dies and says nothing | fixed | 2.7 s (8.9) | 15 s (21) | 10 of 10 |
| | measured | 0.34 s (0.97) | 2.2 s (8.6) | 10 of 10 |
| halves its speed every second | fixed | 0.52 s (4.0) | 23 s (49) | 4 of 10 |
| | measured | 0.43 s (0.90) | 2.8 s (11) | 10 of 10 |

The measuring is 1 to 8 bytes of 470 to 1500 for each change. Measuring also sends less, because less has to go
twice: 1467 bytes instead of 1943 where the network dies, 1002 instead of 1854 where it gets slow.

**The situations 1 to 20 are used up.** Faults were found and fixed with them, so what counts for the thesis has to be
played with others (`--seed 21` and up), and on phones.

**With all three links, Bluetooth, a network and the relay**, which is what the thesis measures, thirty devices in
ten other situations (`--setting event --seed 11`). One of the network and the internet covers for the other, so
the ranking matters where both are lost at once, as when the access point fails that both go through:

| Lost | How | Ranking | 95% of the changes within | The slowest change | All hold the same at the end |
| --- | --- | --- | --- | --- | --- |
| network and internet | cut | fixed | 0.19 s (0.57) | 1.2 s (3.1) | 10 of 10 |
| | | measured | 0.23 s (0.60) | 1.2 s (2.6) | 10 of 10 |
| | silent | fixed | 0.58 s (11.0) | 14 s (18) | 10 of 10 |
| | | measured | 0.20 s (0.77) | 2.2 s (5.0) | 10 of 10 |
| | ever slower | fixed | 0.41 s (0.86) | 14 s (26) | 6 of 10 |
| | | measured | 0.43 s (0.83) | 2.2 s (18) | 10 of 10 |
| the network alone | any | both | 0.20 to 0.30 s (0.64) | 0.3 to 0.6 s (1.3) | 60 of 60 |
| the internet alone | any | both | 0.11 to 0.13 s (0.69) | 0.3 to 0.5 s (2.0) | 60 of 60 |

Two devices with all three are as in the first table where both are lost: 11.8 s against 0.01 s where the links die
silently, and 32 s against 0.07 s where they get slower. Where one is left, 95% are there within 0.09 s in either ranking.

**The relay costs more than the links between phones.** With it a change is 1500 to 4400 bytes for each delivery in the
crowd, and 750 to 1400 without. Every change goes there and comes back beside the way over the neighbours, with a
receipt from each device that holds it.

**What it found on the way:**

- When a second link to a phone came up, nothing that was written after went over either. The session asked
  for itself under the name of the link that had begun it, and was told that the other one is to carry it.
- In 2 of 60 runs one phone took in nothing of one person for up to 74 seconds. Its neighbours wrongly believed
  that it had that person's access record, and never sent it.
- Three phones that only had each other were cut off for 25 seconds, because everybody around them had all the
  Bluetooth links a phone can keep. Now they ask one of those, which takes them in and lets go of another.
- A network on which nothing arrives in time went on counting as a network, so nobody looked over Bluetooth.
  Links that ended there came back at once, and each counted again until it was found out.
- A change went to the relay three times, and each device told the relay its whole position after each change. Both are
  said once now, and only what moved.
- What the others had confirmed was written to the database again at each word from anybody: 1.17 million times for
  174 changes among thirty.

**Harder cases**, twelve devices with all three links, network and internet harmed at once, five situations
(`--size 12 --seed 1201`), the middle run and the worst in brackets:

| What the links do | Ranking | 95% of the changes within | The slowest change |
| --- | --- | --- | --- |
| nothing, all is well | fixed | 0.03 s (0.03) | 0.06 s (0.09) |
| | measured | 0.03 s (0.04) | 0.06 s (0.20) |
| lose what half the devices send | fixed | 0.12 s (0.97) | 6.1 s (7.9) |
| | measured | 0.06 s (0.08) | 0.12 s (0.82) |
| stop for three seconds, work for three, and so on | fixed | 2.2 s (2.5) | 2.9 s (3.1) |
| | measured | 0.09 s (0.11) | 1.2 s (1.4) |
| are gone for 15 seconds and come back | fixed | 10.7 s (12.6) | 13.9 s (14.2) |
| | measured | 0.10 s (0.14) | 0.95 s (1.6) |
| stall now and then | either | 0.03 s (0.05) | 1.0 to 1.1 s (2.1) |
| fall to 4 KB a second and stay there | either | 0.11 to 0.12 s (0.15) | 0.3 s (0.36) |

All 60 runs end with the same on every device. So did every one of the 90 combinations of a harm with what the
devices do meanwhile (a third away, new or started again, 20 changes at once, large changes, all in the same rows,
clocks four minutes apart, apps that are stopped, everybody walking), and 90 more drawn at random.

Played with two devices, those that did not end the same had one link only, which was gone for good, or fell to 60
bytes a second.

Found with them:

- With the relay alone a dead connection was noticed after 37 seconds, and one that only lost what the device sent
  never. A write that is not acknowledged is followed by one question now, and the link is over within ten seconds.
- A relay that opened and never said hello, and a dial that nobody answered, had no time limit of ours.
- A device that came back over a dying network stood behind it for 20 seconds with Bluetooth beside it, because a link
  that never gave its first answer was not judged.
- A door that said yes to a claimed name handed that answer to a link that proved the name in the same moment.
- Of thirty phones on a network that got slower, one was cut off for 14 and one for 25 seconds, because one link that
  nothing had been asked on still looked well, and one was enough to call it a network. More than half have to answer
  now. In eight situations, these two among them, the slowest change takes 2.3 seconds in the middle and 6.8 at worst.
- After a stolen phone a member has to ask to be let in again. The owner's phone hung up before the question had
  crossed the air, and before its own word that the key was replaced had.

**Thirty devices under the stricter limit** for how busy the computer is, before those last two were fixed, four
situations (`--seed 1301`), both networks lost:

| How | Ranking | 95% of the changes within | The slowest change | All hold the same at the end |
| --- | --- | --- | --- | --- |
| silent | fixed | 0.28 s (6.5) | 2.4 s (17) | 4 of 4 |
| | measured | 0.16 s (0.21) | 1.3 s (4.3) | 4 of 4 |
| ever slower | fixed | 0.27 s (0.31) | 22 s (39) | 2 of 4 |
| | measured | 0.22 s (0.28) | 1.9 s (25) | 4 of 4 |

**What was wrong with the measuring itself:** a run counted when the computer was up to 150 ms late. At 100 ms the
slowest changes took up to ten times as long as on a quiet one. The limit is 40 ms now, and the load is kept with the
run. The tables above this one were played with the old limit: both rankings at the same time, so they compare, but the
seconds are to be taken from runs under the new one.

**Checked in every order, and six more things played** (27 December). Three models of the rules that must hold
whatever happens first are checked by tla-ts (`formal/`). Played for the first time: phones of which a third has only
Bluetooth and a third no internet, a crowd split over two networks, a relay that starts again with and without its log,
every link half a second slower, a newcomer to 1500 rows, one medium after the other gone. All end with the same on
every device, in 160 more combinations drawn at random too.

Found by the models:

- A write could be lost unseen behind a late acknowledgement of the one before it.
- A link whose answers take longer than 0.4 seconds was never known to work, and was asked for good.
- A question that was lost while the peer kept sending stayed open, and a link that got good again was avoided.

Found by playing:

- Over a slow network a newcomer never got a long history from the relay: it came as one frame, no whole frame came
  in 37 seconds, and the device hung up and began again. At 4 KB a second and 1500 rows it got none; now they come
  in pages of 32 KB and a link that ends goes on from where it was.
- The check of the day before hung up on a slow network in the middle of a large write, each time. It waits twice as
  long after each such end now.
- A request to switch a radio on made the link it went over look as if it lost things.

**Large changes over slow links** (27 December, the user's word: raise the limit and fix both).

- **Bluetooth carries a change of up to 1.5 MB**, where it dropped what was over 128 KB. All partial messages of a
  link together may hold twice that, the oldest goes first. A frame that is still too large is refused where it is
  sent, and said, and no longer dropped part by part at the far side.
- **A link says when it is at work on a part of a frame** (`FrameLink.onBusy`): Bluetooth for each part that came in
  or was taken, a network for each piece of a frame that is not whole yet. While it is, the link is not judged silent,
  what is under way is not sent again, and what is waited for is not asked for again. Without that a change of 150 KB,
  which takes Bluetooth four seconds, was sent again behind itself after two: five times the traffic, and 39 seconds
  for what takes 10 now.
- **The relay says a large frame before it sends it** (tag 29, from 16 KB on), and a device then waits as long as
  that takes a network of 4 KB a second, and twice as long after each link that ended while one was coming.

Two phones with only Bluetooth, of whose changes every eighth is 150 KB: all arrive, the slowest after 10 seconds,
with 19 KB sent for each delivery, which is what they weigh.

Found on the way: what was under way was sent again whenever a link got slow and the peer had a second one, also
where both were Bluetooth and got slow together. On a radio that stopped every three seconds that happened at each
stop. It is sent again only where a link over another medium works.

Seen and not looked into: two phones sometimes hold two Bluetooth links to each other, one dialled from each side.

Left as it is:

- A newcomer to 1500 rows with only Bluetooth left takes 21 seconds, which is what the radio carries.
- An app that allows writes over 1 MB has to raise `maxMessageBytes` of its Bluetooth transport on every device.
- The Rust client reads past the new frame and does not wait longer for what it says.

## Found on one, moved to another

How the others do it:

- **Quick Share** connects on whatever works first. Then one phone sends the Wi-Fi details over
  that link, the other joins, and both say "last message on the old one". (Google's public source,
  `bwu_manager.h` and `offline_wire_formats.proto`.)
- **AirDrop** is found over Bluetooth and moves over Apple's own Wi-Fi.
- **Xender, SHAREit, Zapya**: "BT scan" or a QR code, then one phone becomes a Wi-Fi access point.
  In the versions studied the files themselves were not encrypted, and the study reads:
  "applications rely on the link layer for confidentiality".
  ([source, 2018-2020 versions](https://arxiv.org/html/2002.03144v2))

Ours:

1. **Find on the cheap radio.** Bluetooth announces and listens. Wi-Fi stays off.
2. **Connect and prove who it is.** Notes already flow.
3. **Something big waits.** The client compares what waits with how long this phone usually takes to
   raise Wi-Fi.
4. **Invite.** One side calls `host()`. The invitation (network name, password, address) goes over
   the link that is already encrypted. The other side calls `join(invitation)`.
5. **Both links stay.** The big file moves, notes keep using what is best.
6. **Nothing big for a while:** `close()`, and Bluetooth carries on.

There is no pairing screen, because membership of the partition already says who may connect. A
hotspot with a bad password does not leak a file, because everything is encrypted above it.

Tried with the real client over simulated links, Bluetooth at 200 kbit/s and 3 s to raise Wi-Fi:

| File | Wi-Fi raised | Done after | Bluetooth alone |
| --- | --- | --- | --- |
| 10 MB | yes, ready at 3.2 s | 3.8 to 5.0 s | 400 s |
| 20 KB | no | 1.2 s | 1 s |


**When to raise it.** 20,000 random cases, against a phone that knows everything:

| Rule | Average | Worst tenth |
| --- | --- | --- |
| Never | 10.3 | 24.0 |
| Always | 2.4 | 6.1 |
| When it saves any time | 1.30 | 1.48 |
| **When it saves twice the wait** | **1.13** | **1.10** |
| Files over 1 MB | 1.13 | 1.05 |

The fixed limit is as good, and that is luck: 1 MB happens to fit the speeds I assumed. The rule
follows the phone and needs no number, so I pick it.

**Which phone can host:**

| Pair | Way |
| --- | --- |
| iPhone and iPhone | Apple's own Wi-Fi (`awdl`). The system finds and connects, no invitation |
| Android and Android | Wi-Fi Aware, or one opens a [local-only hotspot](https://developer.android.com/develop/connectivity/wifi/localonlyhotspot) |
| Android and iPhone | Bluetooth, or the same Wi-Fi. For big files the Android phone hosts, and the iPhone asks its owner before it joins. Not Wi-Fi Aware, see below |
| iPhone hosts | Not possible. Apple staff: Personal Hotspot ["has no developer API at all"](https://developer.apple.com/forums/thread/113933?page=2) |
| Same Wi-Fi already | `lan`. Nothing to raise |

**Wi-Fi Aware between an iPhone and an Android phone does not work today.** Checked 2026-12-24.

- Apple connects only devices that were paired before, each pair once, with a PIN a person types.
  Its framework never shows an app a device that is not paired.
- Android phones need no PIN between each other. The pairing Apple asks for is
  `isAwarePairingSupported()`, from Android 14 and only where the maker built it in.
- Where it is built in, it still fails: the iPhone ignores Android's announcement, shows no PIN, or
  refuses it. Nobody in [Apple's thread](https://developer.apple.com/forums/thread/801280) got
  through, and [a library for both](https://github.com/mahdidavoodi7/react-native-wifi-aware) says
  the same. One project claimed that it works; it is not online any more.
- Between iPhones it works after the PIN, and `awdl` needs none. So on an iPhone it brings us nothing.

So: `wifiAware()` is for Android phones, `awdl()` for Apple's, and `ble()` and `lan()` for both.

**Finding, and not being followed.** A phone that says the same bytes all day can be followed from place
to place. So its announcement is made from its id and a random number that travels with it, new about
every 15 minutes: whoever knows the phone already knows it again, and anybody else reads noise. The
partition's mark is mixed the same way. It does not go by the clock, because a phone with a wrong one has
to be found too.

**Still so:** an iPhone in the background no longer announces its name, and only another iPhone that asks
for our service sees it. It is dialled without a name, and says who it is after.

## A better network in the middle of a file

A file is asked for in parts of 256 KB, each by its place in the file. So there is no "move the
transfer". **The next part is simply asked for on the better link.** That was already built. What
was missing is everything around it. The real client with simulated links, 10 MB:

| What happens | Before | Now |
| --- | --- | --- |
| A better link turns up | moves over, nothing sent twice | the same |
| A better link nobody knows is better | never noticed | tried with one part, then used |
| The link dies and says nothing | stuck, not done after 50 s | goes on by itself: done 3.4 s later, 3.0 s is the least possible |
| A note written just after that | not there after 40 s | 0.6 to 1.0 s |
| 160 Mbit/s with 20 ms delay | 2.6 s | 0.7 s (0.5 s is the least possible) |
| Only a slow link | never starts, says `slow-link` | comes over it if a person waits for it, and raises Wi-Fi meanwhile |

What makes it work:

1. **Each link is asked "did that arrive?"** right after something was sent. No answer in three times
   the usual time, and at least 0.4 s, means lost. An idle link is asked nothing.
2. **The answer also tells the speed**, so what a medium states is only where it begins.
3. **Whoever notices a dead link tells the other over one that works.** Without that the other
   phone kept sending into it, and the file came 2 s later.
4. **A link nobody knows gets one part to try**, at most every 10 s and only when a big file is
   under way. Without that, a better link is never found out.
5. **Six parts are asked for at once**, so a long delay costs little.

The question is left out where the other phone showed by itself that it arrived, which is nearly always.

## What breaking it on purpose found

Seventy-two pairs of phones over radios that lose packets and go out of reach. The first version
left ten pairs stuck for good. After the fixes, none in five more runs of 36 pairs.

- **A later message could arrive before the hello**, because a piece of the hello was lost. Small
  messages now keep their order, and a file never overtakes them.
- **One side hung up and the other never knew.** Ending a link now says goodbye, and a device that
  starts over is shown the access record again.
- **A phone whose app restarted** was taken for its old self, and its packets for old ones. Each
  opening of a link now has its own number.
- **Two phones that refuse each other knocked 1,314 times in a second.** Late packets of a link that
  is over no longer open a new one, and a refusal is remembered.
- **The first message was cut for the wrong size**, because it left before the radio had reported
  one.

## What we waste

Every message between two phones was opened before it was encrypted, and counted. A note
"Buy milk" is 54 bytes of content.

**The big one was a mistake, and not overhead.** After each note it takes in, a phone says where it
stands, and the other one then sent everything after that again, also what was already on its way.
So `n` notes at once cost about `n²/2`:

| Notes at once, phone to phone | Before | With the fix |
| --- | --- | --- |
| 1 | 1.1 KB | 1.1 KB |
| 100 | 1,257 KB, 5,050 copies of a note | 74 KB, 100 |
| 300, at a first meeting | 11,109 KB, 45,450 copies | 298 KB, 600 |
| 20 edits of one title | 56 KB | 15 KB |

The old rule was in `bridge.ts` since 25 August, and the Rust peer had the same one. Both are fixed. The path to a server has its
own code and does not do it: about 1 KB for each note, at 1, 100 and 300.

The fix (`offered.ts`): a note leaves once. It goes again when nothing was confirmed for 2 seconds,
when the other phone asks, or when the link under it changed.

**Then the small messages.** One note was 1,090 bytes in 12 messages, of which 236 were the signed note.
Now, counted the same way:

| | Before | Now |
| --- | --- | --- |
| One note | 1,090 bytes, 12 messages | 568 bytes, 2 messages |
| 100 notes at once | 74 KB | 22 to 24 KB, 22 to 30 messages |
| Two phones meet, nothing new | 3.7 KB | 1.3 KB |
| 12 s with nothing to do | 5 checks | 2 tiny messages, then ever fewer, down to one in 5 minutes |

How: the receipt and "I stand here" leave as one message; copies are compared every 30 s and not after
each note; notes that come together are confirmed together; an access record the other phone showed is
not sent back; "did that arrive?" is asked only where nothing else said so.

**Left:** encryption is 41 bytes on each message, 24 of them a random number where a counter would do.
Three phones that all see each other send three times as much for one note.

**Files on a phone.** Checksum and encryption were JavaScript, which the engine of a phone does not compile:
3.3 and 4.8 MB a second in the emulator. They are the system's own OpenSSL now, over 1,000 MB a second, and
the bytes are the same. One whose answers differ from ours at the start is not used. The file does not come
faster over Bluetooth, whose radio is the limit: 39 s for 3 MB before and after.

## What a note takes on the disk

10,000 notes of 99 bytes each, one after the other, on the phone that wrote them:

| | Bytes for each note |
| --- | --- |
| The text itself | 99 |
| A SQLite table | 161 |
| A Postgres table | 211 |
| `syncmesh`: the app's own table | 160 |
| the signed history, which is what other phones are sent | 312 |
| the values with who wrote each last, to merge by | 263 |
| whose version of the row stands | 63 |
| the record of the write, to say whether it arrived | 139 |
| **`syncmesh`, all of it** | **961** |

It was 1,373. A device's name is 64 letters and was written five times for each note. It is kept once now,
and a number stands for it (`named-once.ts`). The tables are still read and written by their old names,
which are views; an older database is converted as it is opened, 20,000 events in 30 ms. "What is new
since this position" reads only that, 0.65 ms where it was 40. Old history can be cut away (`compaction`).
Postgres keeps the names as they were.

**The mistake was beside that.** The record of who holds a write was one row for each write *and each
device*: 729 bytes more for every device in reach, so 37 KB for one note with fifty of them. It is one row
for each device now, 16 bytes a note with fifty, and a receipt is taken in after 0.02 ms and not 1.5.

## Battery and the background

**What it did before.** On Android the search ran in the most expensive mode there is, listening all
the time, and never stopped. Announcing ran in the fastest mode too. Every idle link was checked every
5 seconds, and the local network was announced on every 2.

**What it does now.** It looks hard for 10 seconds when there is a reason, and else waits in Android's
cheapest mode for the search. It announces itself four times a second all the while, which costs next to
nothing. An idle link is asked after 5 seconds, then ever less.
Two linked phones let their radios meet rarely, and quickly while a file moves. Wi-Fi between phones and
a hotspot are off until something is worth them. On Android a service with its notification keeps the app
alive behind others, and Bluetooth goes on with the phone asleep: seen in the emulator. An iPhone is woken
by the system for a message, and that is written and not seen.

**What the systems allow.**

| | iPhone | Android |
| --- | --- | --- |
| Bluetooth in the background | Yes, declared. The app sleeps and is woken for a message, with ["around 10 seconds"](https://developer.apple.com/library/archive/documentation/NetworkingInternetWeb/Conceptual/CoreBluetooth_concepts/CoreBluetoothBackgroundProcessingForIOSApps/PerformingTasksWhileYourAppIsInTheBackground.html) to act | Yes. The system [can wake the app](https://developer.android.com/develop/connectivity/bluetooth/ble/background) when a device is seen; staying connected takes a permanent notification |
| Who sets how often it searches | The system alone. An app cannot | The app picks one of a few modes |
| Wi-Fi in the background | Stops when the app sleeps. A file somebody started may go on (iOS 26, `BGContinuedProcessingTask`); for phone-to-phone Wi-Fi unproven | Goes on while the notification is there |
| Closed by swiping it away | [Nothing runs](https://developer.apple.com/forums/thread/685525) until it is opened again | Differs by maker |
| Seen by the other kind | An iPhone in the background is found only by iPhones | Found by both |

So two sleeping phones, one of each kind, do not find each other for sure. One that was linked
before the app went to sleep stays linked.

**How often to search.** One day of 5,000 made-up people (`plan/tool/battery-simulation.ts`):

| Rule | Listens a day | Finds somebody after (middle, worst tenth) | Missed |
| --- | --- | --- | --- |
| All the time (Android today) | 1,440 min | 0 s, 1 s | none |
| Android's low power | 144 min | 4 s, 15 s | none |
| 10 s every 5 minutes | 48 min | 2.7 min, 5 min | 0.2% |
| 10 s every 15 minutes | 16 min | 8 min, 15 min | 4.2% |
| **Little, and 10 s when there is a reason; rests while linked** | **67 min** | **8 s, 30 s** | none |

A fixed interval saves the most and makes people wait minutes. Searching for a reason finds somebody
in seconds for a twentieth of what we use today. A reason is: the app was opened, something was
written that has nobody to go to, a link ended, the system woke us. These are minutes of listening
and not milliamperes: I found no well measured figure for those.

### Energy belongs to each radio, and not to one switch

A radio has no single cost. It searches, waits with a link up, is raised, and sends, and each costs
something else. Bluetooth waits cheaply and is dear for a big file, because it sends for so long.
Wi-Fi is dear to wait with and to raise, and cheap for each megabyte once it is up. So every radio
gets a job, and "save" or "fast" only says how much a second of waiting is worth.

5,000 made-up days, two radios (`plan/tool/energy-simulation.ts`). The costs are wide guesses around
old published figures, so the order counts and not the size:

| Rule | Energy, typical | Worst tenth | A file takes |
| --- | --- | --- | --- |
| Everything always on (today) | 119x | 289x | 0.7 s |
| One switch for all, "balanced" | 18x | 40x | 0.7 s |
| One switch for all, "save" | 8x | 20x | 0.7 s |
| **Each radio its own job** | **1x** | **1x** | **5 s** |
| Each its own job, but the wrong one waits | 11x | 26x | 0.7 s |

The last line matters most: the client has to know which radio is cheap to wait with.

**What a transport adds: how to do less.** No numbers, only what its radio can do. The client says
how hard to search, and the transport puts that into its radio's own words.

```ts
open: (medium) => {
  // "off": nothing to look for. "wait": as cheap as it gets. "look": find somebody now
  medium.onSearch((how) => radio.setScanMode({ off: null, wait: "lowPower", look: "lowLatency" }[how]));
  ...
}
```

One that leaves it out can still be turned on and off as a whole, because every transport already
says how to stop. That is the least any radio can do, and enough for one that only carries big files.

**Where the costs come from. Measured, and never typed:**

1. *Our own radios:* measured once on real phones, and shipped as a table. **Not done:** it takes phones.
   Until then Bluetooth and the local network count as cheap, and all others as dear.
2. *Somebody's own radio:* `benchRadio` of `@syncmesh/react-native/bench` runs it in each state for some
   minutes and reads the phone's battery gauge. Android gives the charge left; an iPhone needs Xcode's
   profiler. `apps/radio-bench` is an app that does it, and shows what two phones say to each other.
3. *Nothing measured:* it counts as dear. It never waits while another radio can, and is raised
   only for something to send. Wrong in the safe direction.

**What the client works out from it**, each time something changes:

- Who waits: the cheapest radio that everybody in the partition has.
- Whether to raise a dearer one: what waits, at the speed that was measured, against what raising
  costs. The rule in "When to raise it" becomes a rule about energy too.
- When to let it go: after the last big thing, and not at once, since raising it again costs too.
- What the phone says: charging, battery saver, in the background, the app open.

**What a developer sets.** A goal, and no seconds: an iPhone ignores seconds, and what is right on
one phone is wrong on the next.

```ts
createClient({ schema, procedures, transports: [ble(), lan(), awdl()],
  battery: "balanced",   // or "save", or "fast"
});
client.battery.set("save");   // the app's own switch for its users
```

Whether the app may work in the background is a setting of the Expo plugin (`background`, on by
default), because the phone has to be told when the app is built. It declares Bluetooth on the iPhone,
and the service with its notification on Android.

The phone's own battery saver always wins and means `"save"`. While it charges, `"fast"` costs
nobody anything.

**The rules under it.**

1. Bluetooth does the waiting. Wi-Fi is up only for something big, and goes down after it.
2. An idle link is asked nothing. A check every 5 seconds is about 35,000 messages a day, and on an
   iPhone each one wakes the app.
3. Small notes wait a moment for each other and leave together, unless somebody has the app open.
4. A big file waits for the app to be open, or for a charger, unless a person asked for it.
5. What is missed in the background is caught up when the app is opened.

## What others do

- **Tailscale** "switched from a hardcoded preference order to round-trip latency". It starts on
  the relay so that something works at once, tries every path, and moves over when a better one is
  found. ([source](https://tailscale.com/blog/how-nat-traversal-works))
- **Reticulum** runs over LoRa, serial and Wi-Fi. It uses "interface speeds reported by hardware,
  or try to guess a suitable rate", and lets a person override that.
  ([source](https://reticulum.network/manual/interfaces.html))
- **Meshtastic** measures how busy its channel is and waits longer when it is busier.
  ([source](https://meshtastic.org/docs/overview/mesh-algo/))
- **ICE** (video calls) fixes a preference per type of address and then tests which ones work.
  ([source](https://www.rfc-editor.org/rfc/rfc8445))
- **Briar** has each transport state a maximum delay and idle time by hand.
  ([source](https://github.com/briar/briar/blob/master/bramble-api/src/main/java/org/briarproject/bramble/api/plugin/Plugin.java))
- **Ditto** has four fixed peer-to-peer transports that are switched on or off. Its documentation
  shows no way to add one. ([source](https://docs.ditto.live/sdk/latest/sync/customizing-transport-configurations))
- **Apple** on power: "Low network throughput means radios have to stay on longer to perform
  transactions." So time on the air, which we can count, says much of what a radio costs.
  ([source](https://developer.apple.com/library/archive/documentation/Performance/Conceptual/EnergyGuide-iOS/EnergyandNetworking.html))

## The argument

**A. The developer types the numbers in (today).** Simple, and works the same everywhere. It is
wrong as soon as a wall is in the way, and nothing notices.

**B. The transport reports facts, and the client believes them.** Nobody types anything. But many
radios report nothing, some report the best case, and a wrong driver is believed for ever.

**C. The client measures, and asks for nothing.** Cannot be lied to. But it knows nothing at the
start, learns nothing while idle, and can never find out that bytes cost money.

**D. Facts first, then corrected by measuring.** Picked. It has C's safety, starts better, and is
the only one that can know about money.

## The simulation

`bun plan/tool/transport-simulation.ts`; output in `transport-simulation.out.md`. 600 random
situations of 15 minutes: one phone, three neighbours, two to seven radios. Speeds drift, people
walk away, links die without saying so. Each way of choosing sees only what a phone would see. The
cost of waiting, of energy and of paid data is added up and divided by that of a chooser that knows
the truth. "Today" is our real `scoreRoute`.

| Way of choosing | Cost, typical (1.0 is perfect) | Worst tenth |
| --- | --- | --- |
| Today | 3.1 | 11.2 |
| Believes the device, never checks | 2.3 | 10.0 |
| Speed measured, power typed in | 1.75 | 4.4 |
| Today, but notices a lost message quickly | 1.5 | 5.3 |
| Measures everything, asks nothing | 1.5 | 3.4 |
| Device facts, corrected by measuring | 1.5 | 3.1 |
| **The same, and sends a small note twice when unsure** | **1.3** | **2.8** |

What it changed in the design:

1. **Noticing a dead link is worth more than choosing well.** That alone halves the cost of
   today's code. It is the first thing to build.
2. **A typed-in power figure makes things worse than none** (1.75 against 1.5).
3. **A power figure read from the chip changed nothing** (1.33 against 1.32). So the contract has
   no field for power at all.
4. **Facts nobody checks are nearly as bad as typed ones.**
5. **Knowing whether the phone is charging matters** (1.5 without it, 1.3 with). The phone says
   that, not a transport.
6. **Sending twice when unsure is the cheapest gain left.** It is safe: a second copy of a write
   is already ignored.

What it does not show: the ranges for speed and energy are my estimates, redrawn in every
situation. It says the order of the options does not hang on them. It says nothing about how a
real phone behaves. Every way of choosing that learns also uses about half as much energy again as
the perfect one, and I have no answer to that yet.

## Problems this has to handle

| Problem | Answer |
| --- | --- |
| A link dies silently | No answer in three times the usual time means lost, and it goes another way |
| Two links are equally good and it flips between them | Stay, unless the other is clearly better |
| A big file blocks small notes | Files leave in pieces, and a note goes between them. Built |
| Every message goes out on every radio | Only when unsure, and only small ones |
| Tiny packets (Zigbee, LoRa) | `packetBytes` is reported, messages are cut to fit and only lost pieces go again. Tried with 80 bytes |
| A link works in one direction only | The question gets no answer, so it counts as lost on both sides |
| Both phones turn on Wi-Fi for each other | The one with the smaller id is joined, and the other lets go |
| Opening a hotspot cuts the phone off its own Wi-Fi | Most Android phones do that. Such a phone opens none while it is on Wi-Fi, and says so. For the one that joins: **open** |
| A radio holds only a few links | Which neighbours to keep is built, and gets real link quality |
| Paid data | `metered` is reported. Files wait for a free link unless the app says otherwise |
| Two transports share one antenna | Measured as they are, so each slows as the other is used. Not modelled |
| A legal limit on airtime (LoRa) | **Open.** The transport knows it and can report `suspended`; the client cannot plan around it |
| The app is in the background | The transport reports `suspended` |
| A transport lies | About speed: corrected. About money: believed. It can never read or forge a note, because each link is encrypted and each write signed above it |

## Not known

- With three emulated phones on one simulated radio, some file transfers stall: a phone hangs up on another
  that "went quiet" and they link again. It is older than the work above, and was not seen with two. Whether
  real phones do it is not known.
- Real speeds, delays, range and battery use. No radio code here has run on a real phone.
- The iPhone: its Bluetooth, `awdl`, joining a hotspot and being woken are written and compiled, and
  nothing of it has run.
- Android's Wi-Fi Aware and hotspot between two phones: an emulator has no Wi-Fi to another one. The way
  up to the question on the screen was seen.
- Whether iOS and Android give these readings often enough to be worth reading.
- Whether our Bluetooth should use the repair layer. It has its own cutting, and Bluetooth itself repeats
  what it loses, so nothing asks for it. The Rust peer would have to change with it.
- How three or more phones share one hotspot. All tests here are with two.
