seed 20261219, 300 worlds per experiment

## 1 · Where a write lands when a person is in two organizations (D-4)

| option | misplaced writes per 10,000 | people hit at least once a month | switches that fail for lack of a connection |
| --- | --- | --- | --- |
| one active organization per session, shared by all tabs | 28.4 (7.4 to 83.4) | 15% (9% to 25%) | 20% (4% to 37%) |
| an active organization per tab, seeded from the session | 0 | 0% | 0% |
| every call carries its screen's id | 0 | 0% | 0% |

## 2 · How long access lasts, against how long devices are offline (E6)

Share of the time people spend offline during which the app refuses to write, if lapsed access blocks writing:

| access lasts | office web app | phone app | field app |
| --- | --- | --- | --- |
| 1 hour | 6.2% (1.4% to 12.9%) | 60.2% (42.2% to 69.6%) | 90.8% (80.9% to 93.7%) |
| 4 hours | 0.2% (0.0% to 1.1%) | 29.8% (15.1% to 39.3%) | 69.5% (50.9% to 78.2%) |
| 1 day | 0.0% (0.0% to 0.0%) | 5.1% (0.7% to 10.4%) | 24.2% (9.8% to 34.9%) |
| 7 days | 0.0% (0.0% to 0.0%) | 0.0% (0.0% to 0.9%) | 1.4% (0.0% to 3.6%) |
| 30 days | 0.0% (0.0% to 0.0%) | 0.0% (0.0% to 0.0%) | 0.0% (0.0% to 0.4%) |

Hours a removed person's device can go on receiving new data:

| access lasts | online, server tells it at once (E6) | online, found only at renewal | offline, among phones in range |
| --- | --- | --- | --- |
| 1 hour | seconds | 0.3 (0.2 to 0.3) | 0.7 (0.6 to 0.7) |
| 4 hours | seconds | 1.0 (1.0 to 1.0) | 2.4 (1.2 to 2.6) |
| 1 day | seconds | 6.0 (5.9 to 6.1) | 6.2 (1.8 to 9.0) |
| 7 days | seconds | 42.0 (41.4 to 42.7) | 6.3 (1.5 to 11.5) |
| 30 days | seconds | 179.9 (177.1 to 182.7) | 6.5 (1.6 to 11.5) |

## 3 · The process that runs sync stops: deploys and crashes (D-18)

| measure | per day |
| --- | --- |
| seconds with no server answering sync, one owner and a standby | 63 (21 to 107) |
| the same, a single process and no standby | 157 (52 to 265) |
| writes whose `accepted({ within: 10 s })` says NotYet because of it | 0.018% (0.007% to 0.030%) |
| HTTP calls that fail, if a non-owner holds each for 15 s | 103 (11 to 273) |

## 4 · Old app builds meet an event they were not written for (E2, E3, E16)

Over the 60 days after the server starts writing the new kind of event:

| measure | value |
| --- | --- |
| device-days spent on an old build | 8% (5% to 14%) |
| days until 90% of devices have updated | 11.7 (4.7 to 24.1) |
| days until 95% have updated (999 = never) | 27 (10 to 83) |
| devices that never update | 2.5% (1.3% to 4.6%) |

What an old build does with the event decides what those device-days mean: if it ignores the
new field it judges the write as the server's and reaches a different verdict from new builds;
if it parks what it cannot read, it is only missing those rows until it updates.

## 5 · What an organization admin's device holds, when a role reaches every workspace (D-25)

| a device holds | admins over 1 GB | first sync, slowest 5% of admins (minutes) |
| --- | --- | --- |
| every workspace its access covers | 3.6% (0.2% to 16.2%) | 6 (1 to 22) |
| the workspaces the person has opened | 0.2% (0.0% to 1.7%) | 1 (0 to 5) |

## 6 · How long the server's answer to a write takes (D-13)

| the write's `accepted` has an answer within | share of writes |
| --- | --- |
| 2 seconds | 67% (45% to 86%) |
| 10 seconds | 77% (59% to 92%) |
| 60 seconds | 80% (62% to 95%) |
| never, if the wait had no limit and the screen awaited it | 20% (4% to 37%) |

## 7 · Settings that ship by mistake (D-10, D-17)

| choice | projects exposed |
| --- | --- |
| `devAuth()` refused when the environment says production | 1.7% (0.7% to 4.0%) |
| `devAuth()` answers only this machine | 0% |
| the signing key in the database: a restored dump carries it (per year) | 57% (32% to 78%) |
| the signing key from the environment in production | 0% |

## 8 · A day of offline work, and a rule over a column somebody else can change

| rule on the job | updates refused at sync | working days on which a technician loses something |
| --- | --- | --- |
| `update: eq(row.assigneeId, user.id)` | 3.2% (0.9% to 6.9%) | 44% (15% to 75%) |
| work recorded as new rows the technician owns (`insert` only) | 0% | 0% |

## 9 · A unique index on a synced table, with numbers taken on the device

| how the unique value is chosen | days with at least one collision |
| --- | --- |
| the next number, read from the device's own copy | 100% (14% to 100%) |
| made by the server afterwards (`server.watch`), or a random id | 0% |

## 10 · The server's memory of refused writes holds 128

| measure | value |
| --- | --- |
| refused writes arriving at one server per day | 715 (55 to 6396) |
| days until the list is full and starts forgetting | 0.18 (0.02 to 2.27) |

## 11 · A short-lived job becomes the process that runs sync (D-18)

| measure | per month |
| --- | --- |
| times a job takes over sync | 7.9 (1.3 to 36.3) |
| extra seconds with every device reconnecting twice | 358 (60 to 1633) |
| the same, when jobs call the owner and never run sync | 0 |

## 12 · A browser that clears storage after seven days away

| measure | value |
| --- | --- |
| Safari visits that find the device's copy gone | 14.1% (3.4% to 24.6%) |
| visits per 1,000 that lose unsent writes with it | 3.00 (0.61 to 8.65) |

## 13 · An old tab and a new tab after a deploy, sharing one copy

| measure | value |
| --- | --- |
| people who, on a given day, have two builds of the app open on one device | 30% (18% to 47%) |

## 14 · A restore that leaves two different events under one id

| how the server numbers its own writes | restores that fork |
| --- | --- |
| one key, last number plus one (today) | 91% (29% to 99%) |
| one key, start checks the database's identity and a restore command | 11.5% (2.9% to 26.4%) |
| a signing key per start | 0% by construction |

| measure | value |
| --- | --- |
| events sharing an id with a lost one, in a restore that forks | 10 (1 to 103) |

## 15 · Authors in one organization after two years, with a signing key per start

| measure | value |
| --- | --- |
| device authors | 37 (9 to 216) |
| server keys, nothing trimmed | 427 (49 to 1370) |
| server keys, history trimmed to 90 days | 53 (6 to 169) |
| positions exchanged on meeting, one server key (KB) | 1.3 (0.3 to 7.6) |
| the same, a key per start, nothing trimmed (KB) | 17.3 (3.0 to 52.2) |
| the same, a key per start, trimmed to 90 days (KB) | 3.8 (1.0 to 10.8) |

## 16 · Accepted writes lost in a restore: what devices bring back

| a device keeps a signed event for | back within a day | never back |
| --- | --- | --- |
| dropped as soon as the server has it | 0% (0% to 0%) | 100% (100% to 100%) |
| 1 day | 91% (56% to 99%) | 7% (1% to 42%) |
| 7 days | 99% (93% to 100%) | 0.1% (0.0% to 0.9%) |
| 30 days | 99% (93% to 100%) | 0.1% (0.0% to 0.9%) |

## 17 · Devices that have heard a notice from the key holder

| after | from the server only | also carried by other devices |
| --- | --- | --- |
| 1 hour | 50.3% (31.4% to 65.7%) | 51.6% (32.3% to 67.4%) |
| 1 day | 65.8% (47.0% to 81.8%) | 77.0% (47.8% to 95.8%) |
| 7 days | 88.1% (78.2% to 95.2%) | 95.1% (79.0% to 98.7%) |
| 14 days | 93.0% (86.8% to 96.9%) | 95.8% (87.5% to 98.7%) |
| 30 days | 95.6% (92.4% to 98.0%) | 96.4% (92.9% to 98.7%) |
| 90 days | 97.0% (94.9% to 98.7%) | 97.1% (95.0% to 98.8%) |

## 18 · Minutes to take in a table that already has rows

| path | median app (minutes) | apps that take over 10 minutes |
| --- | --- | --- |
| one event per row, ordinary path | 9.5 (5.3 to 19.0) | 49% (39% to 63%) |
| 1,000 rows per event, ordinary path | 2.4 (1.6 to 4.0) | 26% (20% to 34%) |
| 1,000 rows per event, bulk path | 0.2 (0.1 to 0.5) | 4% (2% to 9%) |

| measure | value |
| --- | --- |
| bulk path, the 95th percentile app (minutes) | 7 (3 to 18) |

## 19 · Opening a file with no connection

| when a device fetches a file | offline opens that find no bytes | stored on the median device (GB) |
| --- | --- | --- |
| when something asks for it | 83% (72% to 94%) | 0.54 (0.15 to 1.42) |
| with its row, no limit | 4% (1% to 8%) | 3.89 (1.20 to 6.20) |
| with its row, newest first, within 2 GB | 31% (11% to 46%) | at most 2 |

| measure | value |
| --- | --- |
| devices whose files exceed 2 GB with no limit | 70% (34% to 83%) |
| stored on the 95th percentile device with no limit (GB) | 28.4 (8.7 to 44.9) |

## 20 · Files sent within 30 minutes over a mobile connection

| how a file travels | sent within 30 minutes |
| --- | --- |
| whole, in one frame (today) | 71% (62% to 84%) |
| in chunks, continuing after a drop | 100% (99% to 100%) |

| measure | value |
| --- | --- |
| files over 8 MiB, which cannot be sent whole at all | 29% (16% to 38%) |

## 21 · Per 1,000 moves of a row to another partition

| how a move is made | late edits lost | rows left pointing at an id that is gone |
| --- | --- | --- |
| same id, late edits refused | 36 (3 to 236) | 0 |
| same id, late edits forwarded where their author may write | 13 (1 to 93) | 0 |
| delete and insert under a new id | 36 (3 to 236) | 4606 (448 to 7767) |

## 22 · Device-days in the first 60 on which a device sees nothing new from others

| how access is issued | device-days blind, all apps |
| --- | --- |
| the new format for everyone at once | 15.7% (6.8% to 23.7%) |
| the new format only for apps that nest, no old format beside it | 2.9% (1.0% to 5.8%) |
| the oldest format that can say it, both where an old one says part | 0% for partitions an old build can read |

## 23 · A new device's first sync of one organization

| what the server sends | median (seconds) | 95th percentile (minutes) | over a minute |
| --- | --- | --- | --- |
| every event since the start (today) | 180 (59 to 754) | 36.6 (10.8 to 144.3) | 78% (50% to 96%) |
| the rows as they stand, then what is newer | 15.2 (4.9 to 73.0) | 2.9 (1.0 to 14.3) | 18% (5% to 56%) |

