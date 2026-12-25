# Rounds

A ward station: patients, and the readings taken at their beds.

```sh
bun run server    # the ward's server, on http://localhost:4330
vp dev            # the page while you work on it, on http://localhost:5199
```

The server keeps one SQLite file. Every screen and every phone keeps a copy of the ward and works
from it, so a reading taken where there is no signal is on the wall once the phone is back.

A reading is never edited. A correction is a reading of its own that names the one it amends: two
people who correct the same reading while apart both keep what they wrote.

The station has no sign-in, so the server takes whoever reaches it for the ward. `apps/notes` is the
same kind of app with accounts.
