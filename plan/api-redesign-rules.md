# Rules: one expression language, and abilities

2026-12-19. **Part of the proposal in `plan/api-redesign.md`. Nothing in this file is built, and
the code samples have not been compiled.** It replaces the "Rules" table in that document's
schema section and adds to its decisions and its list of changes underneath.

Jace's asks, in a side conversation on the proposal:

- custom roles and abilities, changed without a release;
- no ability name that somebody types by hand ("if the note table is removed then what?");
- a rule language as expressive as CEL: "we need basically our own version of CEL";
- used for business logic, "not just on the tables" for who may read a row.

---

## 0 · The short version

**Today's API** has 14 kinds of rule. Each compares one column to a constant, or to something
the user's access carries. A rule cannot compare two columns, compare a new value with the old
one, do arithmetic, measure a text or look inside a list.

**Proposed**: one typed expression language with about 35 operators. It is used in four places:
who may do something (`allow`), what must be true of a row whoever writes it (`check`), who may
read a column (`fields`), and who may run a server action (`actions`).

Why business logic belongs here and not in a handler: a handler runs once, on the device that
makes the write. No other device runs it, and a modified client can skip it. A rule in the
schema is judged by every device and by the server, for every write, wherever it came from.

**Abilities** are never typed by hand. An ability is a table and an operation, or a declared
action, and the list is derived from the schema. Roles are data: rows in the app's database
that say which abilities a role has.

Three things stay out of the language on purpose: other rows, the judging device's clock, and
regular expressions. Section 3 says why and what to use instead.

**All of it works with no connection.** A device holds the rules, its user's abilities and the
rows, so it judges without asking anybody. A device never stops writing, and renewed access
reaches it through other devices, not only from the server. Section 11 has the detail.

**Checked against the engine.** I ran eight offline cases on real devices
(`plan/tool/offline-probe.test.ts`). Six faults turned up, and all six are now fixed in the
engine (`plan/decisions/D52.md`). Section 11 has the cases before and after.

**Decisions for you** are in sections 9 and 11. Four touch something already settled or built:

| # | Decision | Touches |
| --- | --- | --- |
| R-6 | Things a user may do that are not a row write are declared as `actions` in the schema | your rule that the schema is the only permission model (D10, D50); this keeps it |
| R-7 | A device that cannot evaluate a rule sets the write aside, and never judges it by older rules | today's fallback to the bundled rules (D31) |
| R-8 | A write made after its author's access ended is applied and marked, not held back (section 11). Not built | the engine, which holds it until a renewal arrives |
| R-9 | A refused write is taken back out on every device: the key holder corrects by itself (section 11). **Built** | where the app had to call `correct` |

---

## 1 · What it looks like

An invoice with a life cycle. Every line below is judged on every device.

```ts
invoices: {
  table: invoices,
  partition: organization,
  abilities: ["approve"], // beside read, insert, update, delete, which every table has

  allow: ({ user, row, next, granted, can, and, or, eq, ne, unchanged, moves }) => ({
    read: granted,

    // a new invoice is a draft, in the name of whoever writes it
    insert: and(granted, eq(row.status, "draft"), eq(row.createdBy, user.id)),

    update: and(
      granted,
      unchanged(row.createdBy),
      or(
        // its author edits a draft
        and(eq(row.status, "draft"), eq(row.createdBy, user.id), unchanged(row.status)),
        // somebody else, who may approve, moves it on
        and(moves(row.status, { from: "draft", to: "approved" }), can.approve, ne(row.createdBy, user.id)),
      ),
    ),

    // only a draft can be deleted
    delete: and(granted, eq(row.status, "draft")),
  }),

  // true of every invoice, whoever writes it, the server included
  check: ({ row, and, eq, gte, lte, add, length }) =>
    and(
      gte(row.net, 0),
      eq(row.total, add(row.net, row.tax)),
      lte(length(row.title), 120),
      lte(row.issuedOn, row.dueOn),
    ),
},
```

Nothing in it is a string that names a table, a column, a role or an ability. `row.status` is
typed from the Drizzle table, `can.approve` from the `abilities` line above it, and `granted`
means "this user's role was given this operation on this table".

---

## 2 · The language

A rule is a value built by typed functions. It is stored and sent as data (JSON), as rules are
today, so the same rule can ship in the app, be published for one organization, and be
evaluated by the TypeScript engine, the Rust peer and SQL.

### 2.1 What a rule can read

| Handle | What it is | Where it exists |
| --- | --- | --- |
| `user.id`, `user.<field>` | Whoever is acting, and what the server vouches for about them (`schema.user`) | everywhere |
| `row.<column>` | The row. In `read`, `update` and `delete`: the row as stored. In `insert` and in `check`: the row being written | everywhere |
| `next.<column>` | The row as an update leaves it | `update` |
| `input.<field>` | What the caller passed | `actions` |
| `at` | The time the write was made, from the write's own stamp | writes |
| a constant | A text, a number, a boolean, `null`, a list of those | everywhere |

Using a handle where it does not exist is a compile error: `next` in a `read` rule does not
type-check.

An earlier discussion used `old.x` for the stored row. I kept `row`, because the main proposal
already uses it. It is yours to rename.

### 2.2 The operators

| Group | Operators | Notes |
| --- | --- | --- |
| Compare | `eq`, `ne`, `gt`, `gte`, `lt`, `lte` | Between any two values of one type: a column and a constant, two columns, a column and a user field |
| Combine | `and`, `or`, `not`, `always`, `never`, `when(condition, then, otherwise)` | |
| Missing values | `isNull`, `isNotNull`, `coalesce(value, fallback)` | |
| Membership | `inArray(value, list)` | The list is constants, a list the user carries, or a JSON list column |
| Lists | `size(list)`, `some(list, (item) => …)`, `every(list, (item) => …)` | Over a JSON list column or a list the user carries |
| Numbers | `add`, `sub`, `mul`, `div`, `mod` | |
| Text | `length`, `startsWith`, `endsWith`, `contains` | |
| The write | `changed(row.x)`, `unchanged(row.x, …)`, `changesOnly(row.x, …)`, `moves(row.x, { from, to })` | `moves` is `and(eq(row.x, from), eq(next.x, to))` |
| Abilities | `granted`, `can.<ability>`, `user.role("admin")` | Section 5 |

Named rules stay plain TypeScript: a rule is a value, so a function that returns one is reuse.

### 2.3 What is pinned, so that every evaluator agrees

A rule is evaluated in four places: TypeScript, Rust, SQLite and Postgres. Where they differ by
default, the language fixes one answer.

| Question | Answer |
| --- | --- |
| A value is missing, or two values are of different types | The rule **fails**, and a failed rule refuses. A failure is not `false`: `not(…)` of a failure is still a failure. Today a missing value reads as `false`, so `not` turns it into `true` |
| Whole numbers | Exact up to 2^53. A result beyond that fails |
| Division by zero, a result that is not a number | Fails |
| Length of a text | Counted in Unicode code points |
| Order of two texts | By code point. JavaScript's own `<` orders by UTF-16 unit and differs for some characters |
| Size | A rule has at most 256 operators. `some` and `every` visit each item once. A rule always ends |

Every operator gets cases in `conformance/policy-vectors.json`, which both the TypeScript and
the Rust evaluator must pass. That file exists today for the 14 current kinds.

### 2.4 Read rules use part of the language

A `read` rule and a `fields` rule are also turned into SQL: into Postgres row-level policies
when asked, and into the filter a device's `db` applies to every query. So they may use only
what SQL answers identically on both databases:

| | Compare, combine, missing values, membership | Numbers, text, lists | `next`, `at`, the write operators |
| --- | --- | --- | --- |
| `read`, `fields` | yes | no | no |
| `insert`, `update`, `delete`, `check`, `actions` | yes | yes | yes, where the handle exists |

Using more in a read rule is a compile error. The read part can grow later, operator by
operator, as each is proven to give the same answer in SQL and in the interpreter.

---

## 3 · What is left out, and what to use instead

| Left out | Why | Use instead |
| --- | --- | --- |
| **Another row** ("is this user a member of the row's project?") | Two devices can hold the other row in different versions when the write reaches them, and would judge it differently | The server puts the list of project ids in the user's access; the rule is `inArray(row.projectId, user.projects)` |
| **The judging device's clock** (`now`) | Every device judges at a different moment | `at`, the write's own time (R-3), or a server action |
| **Regular expressions, upper and lower case** | JavaScript, Rust, SQLite and Postgres each answer differently | `startsWith`, `endsWith`, `contains`; a format check in the procedure's input |
| **Anything outside the data** (a payment, an email, a count across rows) | A rule only reads | A `.server()` procedure, or `server.watch` and a correction |

This is where it stops short of CEL. CEL in InstantDB and Firestore runs on one server that
sees every row. These rules run on a phone with no connection, and have to give the answer the
server will give later.

---

## 4 · Where rules are used

| Place | The question | A refusal reads |
| --- | --- | --- |
| `allow` on a table | Who may read, insert, update, delete | `NotAllowed`, with the part that failed, in words |
| `check` on a table | What is true of every row, whoever writes it | `Invalid`, with the part that failed |
| `fields` on a table | Who may read one column | The column comes back absent |
| `actions` in the schema | Who may run something that is not a row write | `NotAllowed` |
| `useCan(api.x.can(input))` | Would this be allowed? | A boolean; `api.x.can(input)` awaited gives the sentence |
| Rules published for one organization | The same four, changed without a release | Section 6 |

**`allow` and `check` differ in who they bind.** `allow` is about the user. `check` is about
the data: it binds every writer, the server's own writes and its corrections included.

`check` also answers a fault recorded in `plan/api-gaps.md`: a column check written as a zod
schema can give a different verdict on two devices that bundle different zod versions, and the
Rust peer cannot run it at all. A `check` in this language gives one verdict everywhere. Zod
stays where it is only run once: on a procedure's input.

---

## 5 · Abilities

### 5.1 Nobody types a name

| Ability | Where its name comes from |
| --- | --- |
| `invoices.read`, `.insert`, `.update`, `.delete` | The table's key in the schema and the operation |
| `invoices.approve` | The table's `abilities` line |
| `exportReports` | An entry in the schema's `actions` (5.4) |

The list is derived and typed:

```ts
schema.abilities
// { invoices: ["read", "insert", "update", "delete", "approve"], notes: […], actions: ["exportReports"] }
```

In a rule, `granted` is the ability for the operation and table it is written in, and
`can.approve` is one of that table's own. Neither is a string.

### 5.2 Roles are data

A role is a row in the app's database that lists abilities. When a device's access is issued,
the server reads the member's role, looks up its abilities and puts them in the access. Every
device then checks them offline.

```ts
auth: {
  user: …,
  memberships: async (user) =>
    (await rolesOf(user.id)).map((held) =>
      organization.membership(held.organizationId, { abilities: held.abilities }),
    ),
}
```

| Piece | What it does |
| --- | --- |
| `schema.abilities` | What the admin screen draws its checkboxes from |
| `schema.parseAbilities(value)` | Checks what an admin saved against the list; an unknown name is refused as a typed error |
| `schema.abilities.all`, `.only({ notes: ["read"] })` | Typed values for the roles an app seeds in code |
| `betterAuthAdapter(auth, { organization })` | Hands `schema.abilities` to better-auth's access control as its statement, and reads each member's abilities from the role better-auth holds. That better-auth's runtime roles fit this has not been checked against its current docs |
| `server.access.refresh(userId)` | A role changed: re-issue that user's devices now |

Fixed roles stay as the short form: `roles: ranked("owner", "admin", "member")` and
`user.role("admin")` in a rule. An app uses one, the other, or both.

Two limits:

- **Delay.** A device keeps the abilities it has until fresh access reaches it, from the
  server or carried by another device. Taking an ability away is not instant on a phone nobody
  has met. Section 11 covers what bounds it.
- **Size.** Abilities travel as names inside the device's access. Fifty tables is about 250
  names, a few kilobytes by my estimate, sent at each renewal. A list of row ids does not
  belong in it.

### 5.3 When a table goes, or is renamed

| Event | What happens |
| --- | --- |
| The table is removed from the schema | Every reference stops compiling: seeded roles, `api.invoices.*`, `useCan`. The admin screen loses its checkboxes, because it draws from the list |
| Role rows still name the old abilities | Harmless: no rule asks. At start the server compares stored roles with `schema.abilities` and logs each stale name. The schema's `dropped` list lets it say "the table was dropped" rather than "unknown name" |
| The table is renamed | The entry says what it was: `memos: { table: memos, formerly: "notes", … }`. The server reads a stored `notes.*` as `memos.*` when it issues access, and logs that role rows still use the old name. The line is deleted once they are rewritten |
| An old device still has the table | The engine's existing handling of a dropped table. Unchanged |

### 5.4 Things that are not a row write

"Export a report" and "invite a member" write no synced row, so no table carries their rule.
They are declared in the schema, next to the tables:

```ts
syncSchema({
  user,
  tables,
  actions: {
    exportReports: {
      partition: organization,
      allow: ({ granted }) => granted,
    },
    inviteMember: {
      partition: organization,
      input: z.object({ role: z.string() }),
      // an admin may invite, and nobody hands out the owner role this way
      allow: ({ granted, input, and, ne }) => and(granted, ne(input.role, "owner")),
    },
  },
});

export const procedures = {
  reports: {
    export: mutation
      .in(organization)
      .performs(schema.actions.exportReports)
      .output(z.object({ url: z.string() }))
      .server(),
  },
};
```

The server judges the action's rule before the body runs. A device asks the same question with
`useCan(api.reports.export.can(input))`, from the abilities it holds, so the button is hidden
without a round trip. An action belongs only to a `.server()` procedure, because only the
server can enforce it.

---

## 6 · Rules changed without a release

The engine can already publish a table's rules for one organization as data. They sync to that
organization's devices and take the place of the ones in the app.

```ts
await server.rules.set(organization.of(id), {
  invoices: { delete: ({ never }) => never },
});

schema.parseRules(json); // what an admin's rule editor saved, checked against the schema
```

With section 5, that gives three things an organization can change with no release:

| Changed | By | Needs a release |
| --- | --- | --- |
| Which abilities a role has; a new role | A row in the app's database | no |
| The rule itself, for one organization | `server.rules.set` | no |
| A new ability, a new column, a new action | The schema | yes |

---

## 7 · A device that does not know an operator

Rules that ship inside the app are never a problem: the app ships with the evaluator for them.
The case is a rule published as data that reaches a device, or a Rust peer, built before one of
its operators existed.

**Today's behaviour**: a device that cannot read a published rule falls back to the rules in
its own bundle. Two devices then judge one write by different rules. This is a recorded fault
(D31).

**Proposed**:

- Every published rule carries the language level it needs: level 1 is today's 14 kinds, level
  2 is this document. It is worked out from the operators used, never typed.
- A device below that level **sets the write aside**: it keeps the bytes, passes them on and
  does not apply them, exactly as it treats an event from a newer build that it cannot read.
  It reports that it needs an update.
- A write made on such a device against a rule it cannot evaluate is refused with
  `NeedsUpdate`.

---

## 8 · What must change underneath

Sizes are my estimates from reading the code.

| # | Change | Size | Notes |
| --- | --- | --- | --- |
| **L1** | **Operands are values.** Every comparison takes two values, where today each rule kind has a column and a constant built in. Today's 14 kinds become spellings of the new ones | Medium | The rule data format gains kinds; old rule data still reads |
| **L2** | **A failed rule refuses**, and `not` does not turn a failure into a pass | Small | Changes a verdict only where a value was missing under a `not` |
| **L3** | **`next` and `at`** given to the evaluator. Today it is given the stored row and the columns the write sets | Small | |
| **L4** | **Numbers, text, lists**, with the pinned answers of 2.3 | Medium | Written twice: TypeScript and Rust (`crates/syncmesh-core/src/policy.rs`) |
| **L5** | **`check`**: a rule that binds every writer | Small | |
| **L6** | **Abilities in a device's access**, per partition | Medium | Rides the grant format change the main proposal already needs for a role per partition (its E3) |
| **L7** | **`actions`**, and `.performs(action)` on a server procedure | Small | |
| **L8** | **Read rules to SQL** for the operators of 2.4, in both dialects, tested against the interpreter | Medium | `packages/storage/src/rls.ts` does this for today's kinds on Postgres |
| **L9** | **Language levels**, and setting a write aside instead of falling back | Medium | Replaces today's fallback |
| **L10** | **Refusals in words**: which part of a rule failed | Small | `explain` and `ruleText` exist for today's kinds |

**Found by running the engine on 2026-12-19, and since fixed** (section 11, D52):

- **A rule read the value being written before the stored one.** So
  `update: rowIs({ status: "draft" })` refused every write that changed `status`: a move out of
  draft could not be written at all.
- **The same reading let a member take a row over.** With `update: owner("authorId")`, a
  member who was not the author was refused a plain edit, and allowed the same edit when it
  also wrote their own id into `authorId`. The key holder accepted it.

The engine now reads the stored row for `owner`, `claim` and `rowIs` rules, which is what `row`
means in an update (2.1). `next`, for rules about the value being written, is still to build.

---

## 9 · Decisions, with the arguments

### R-1 · Typed values, not CEL text

| | |
| --- | --- |
| Options | (a) today's 14 kinds; (b) CEL itself, as text; (c) a typed expression language of our own, stored as data |
| For (c) | Columns, user fields and abilities are checked by the compiler. A removed column breaks the build, not production. The other libraries' rule languages (CEL in InstantDB, Firestore's rules, PowerSync's YAML) are text that nothing checks against the app's schema, and that is a recorded complaint about them |
| Against | It is ours to specify, test and keep equal in two languages and two databases. CEL has a published spec and existing implementations |
| Why not (b) | CEL's numbers, its regular expressions and its time types would each need an implementation in TypeScript and in Rust that agree exactly, and a translation to SQL for read rules. It is also a second language inside a TypeScript file |
| Pick | **(c)** |

### R-2 · What stays out

| | |
| --- | --- |
| Options | (a) allow a rule to look up another row; (b) keep other rows, the device's clock and regular expressions out |
| For (b) | A rule gives one answer on every device, offline. That is the property the whole permission model rests on |
| Against | "Is this user a member of the row's project" is the commonest rule in a business app, and it has to be written as a list in the user's access. A large list makes a large access |
| Pick | **(b)** |

### R-3 · `at`: the write's own time

| | |
| --- | --- |
| Options | (a) no time in rules at all, as today; (b) `at`, read from the write's stamp |
| For (b) | "Editable for fifteen minutes", "no bids after closing" are business rules. The stamp is part of the write, so every device reads the same value |
| Against | The stamp comes from the writing device's clock. A device cannot stamp far ahead (the engine sets such a write aside), but a modified client can stamp in the past. So `at` holds honest devices to the rule and does not stop a cheat |
| Pick | **(b)**, documented as exactly that. A window that must hold against a cheat is a server action |

### R-4 · `check` beside `allow`

| | |
| --- | --- |
| Options | (a) one `allow` block for everything; (b) `allow` for who, `check` for what is valid |
| For (b) | "Total equals net plus tax" is not about anybody. Written inside `allow` it is repeated in `insert` and `update`, and the server's own writes skip it |
| Against | Two places to look |
| Pick | **(b)** |

### R-5 · Abilities derived from the schema

| | |
| --- | --- |
| Options | (a) fixed roles in code only; (b) abilities as strings the developer lists; (c) abilities derived from tables, operations and actions |
| For (c) | Your objection to (b): nothing ties `"notes.delete"` to the notes table. Derived, a removed table removes its abilities from the types and from the admin screen |
| Against | A table rename needs a `formerly` line until stored roles are rewritten |
| Pick | **(c)**, with fixed roles kept as the short form |

### R-6 · `actions` in the schema

| | |
| --- | --- |
| Options | (a) an `if` in the server procedure's body; (b) `.allow(rule)` on the server procedure; (c) `actions` in the schema, and the procedure says which one it performs |
| For (c) | It keeps your rule that the schema is the only permission model. Every ability is in one list. The device can answer `useCan` for it |
| Against | One more block in the schema and one more line on the procedure. (b) is shorter |
| Why not (b) | It puts a permission on a procedure, which you ruled out. The reason for that rule does not strictly apply here, since only the server runs a `.server()` body, so this one is close |
| Pick | **(c)**. Yours to overrule |

### R-7 · Set aside, never fall back

| | |
| --- | --- |
| Options | (a) a device that cannot read a published rule uses the rules in its bundle, as today; (b) it sets the write aside and asks for an update |
| For (b) | Two devices never judge one write by two rules |
| Against | An old device stops applying that organization's writes to that table until it updates. With (a) it carries on, possibly wrongly |
| Pick | **(b)** |

---

## 10 · What this does not change

- Rules are data, judged by every device and the server.
- The schema is the only permission model.
- An operation with no rule is refused.
- A handler still runs once, where the write is made. It is for making the write, not for
  guarding it.

---

## 11 · Offline

### Why nothing here needs the server at the moment of a write

| A rule reads | Where the device has it |
| --- | --- |
| The rule | In the app, or synced as a row when it was published for the organization |
| The user's id, role, abilities and vouched fields | In the device's access: one signed record the server issued, kept on the device |
| The row, and the write | The device's own database |

So `useCan` and the write itself give the same answer with no connection, and it is the answer
the server gives later, because the server reads the same three things.

**Custom roles do not need the roles table on the device.** The server turns a role into its
abilities when it issues the access. The device holds the result, not the lookup.

**Two devices with no server between them** (Bluetooth, LAN). Each sends its access first. The
other checks the server's signature on it, which it can do offline because it has had the
server's public key since it enrolled, and then judges that device's writes by the abilities in
it. The engine does this today for roles.

### A device never stops working

This is an offline, device-to-device engine. So two rules come first, and everything else in
this section follows from them:

1. **No timer and no missing server ever blocks a write.** A device writes to its own copy for
   as long as it likes, with or without anybody in reach.
2. **Nothing here depends on reaching the server.** A device's access is about 100 signed
   bytes. Bytes travel over anything, another phone's radio included.

### How access is renewed, with no server in reach

A device's access has an end time. The end time does not stop the device. It only bounds how
long **other** devices take its writes on the strength of an old vouching.

Renewal travels through the devices, three ways. The first two exist in the engine today for a
device's first access (`plan/flows/grant-onboarding.md`); the proposal uses them for renewal
too.

| Path | How | Exists today |
| --- | --- | --- |
| **Carried** | Whoever holds the signing key re-issues access for every member's device ahead of time. Every device hands all the access records it holds to every device it meets, before anything else. So a phone in a basement gets its fresh access from the colleague who was upstairs an hour ago | Carrying a renewal through a device in between: yes, run V3 below. Re-issuing ahead of time for everyone: no, the app calls `renew` |
| **Asked for through a neighbour** | A device that wants fresh access asks whoever is near. A neighbour with a path to the key holder passes the question on and brings the answer back, now or hours later. The neighbour cannot forge, alter or redirect it; it can only be slow | For a first access: partly built. For renewal: no |
| **The key is in the room** | For a group with no server at all, the signing key lives on one member's phone, and a second owner's as a spare. That phone renews the others whenever they are near | Issuing from a phone: yes |

### After the end time, with nobody to renew

A crew at sea for a month, lifetime seven days, no key holder aboard.

- Every device keeps writing. Nothing is refused locally.
- Devices keep exchanging those writes and keep them.
- **Decision R-8:** what a device does with a write from an author whose access has run out.

| Option | On the ship | When the ship is back in reach |
| --- | --- | --- |
| (a) Hold it unapplied until fresh access for the author arrives. What the engine does | After day seven the crew stop seeing each other's new work | Everything held is judged and applied |
| (b) Apply it, marked "not yet re-vouched", and judge it again when fresh access or a withdrawal for that author arrives | The crew keep working together the whole month | Writes by anyone removed in the meantime are taken back out |

**Pick: (b).** People who are together and cut off must keep seeing each other's work. That
is what the engine is for. The lifetime then decides one thing only: after how long a write is
marked as not yet re-vouched. An app that cannot accept (b) for some data sets a short lifetime
on that partition and takes (a) for it.

The engine used to refuse a device's **own** write once its access had run out. That is fixed
(run V1 below).

### Taking access away, with no server in reach

- A withdrawal is a signed record that travels device to device, like the access itself.
- A write is judged by the time it was made. What a member wrote before removal stands; what
  they wrote after does not, in whatever order the two arrive.
- A device that is connected to the key holder is told at once.
- One organization can demand a shorter window for its own data (`grace`, exists today).
- A modified client can stamp a write before its removal. The engine accepts this limit today.

### What needs the key holder, and nothing else does

| Thing | Why |
| --- | --- |
| A server action (`.server()`) | Only the server runs it. Through a neighbour with a connection it still works; with none it fails at once and nothing is queued |
| A new membership, role or ability taking effect | Somebody with the key has to sign it. It then travels by the three paths above |

### The setting

```ts
access: { lifetime: Temporal.Duration.from({ days: 7 }) }
partition("clinic", { access: { lifetime: Temporal.Duration.from({ hours: 4 }) } })
```

Seven days if the app says nothing. It never means "the device stops after this long". The
name `lifetime` is my pick to replace `validFor` and is not yet agreed.

### What the engine did, and does now: run on 2026-12-19

`plan/tool/offline-probe.test.ts` builds real devices on the engine and prints what happens.
Its output is `plan/tool/offline-probe.out.txt`. Rerun it with:

```sh
bun test --conditions=@syncmesh/source plan/tool/offline-probe.test.ts
```

The first run found six faults. All six are fixed in the engine, in TypeScript and Rust, and
recorded in `plan/decisions/D52.md`. The table is the same cases before and after.

| Run | Case | Before | Now |
| --- | --- | --- | --- |
| V1 | A device's access ends at 30 minutes; it writes at 45, nobody in reach | Refused: `NoGrant` | Written. `can` agrees |
| V2 | A write made while access was valid reaches another device after it ended | Set aside until a renewal arrived | Applied on arrival: judged by when it was made |
| V3 | A renewal carried by a device in between, to a phone that never meets the key holder | Worked | Works |
| V4 | A is removed at 10 minutes and writes at 20. B applies it, then hears | B and A kept the row for good | The key holder corrects it: all three hold the same rows |
| V5 | A and B each move one row out of draft, neither having heard of the other | Could not be written at all: a rule on `status` refused any write that changed `status` | Each is allowed where it was made; the key holder keeps the first to reach it and corrects the other. All three agree |
| V5b | A closes a task. B, not having heard, edits it | B kept its edit for good | Corrected: all three agree |
| V6 | A's role is lowered. A, offline with the old access, deletes a row | A never got the row back | Corrected: the row comes back on A |
| V7 | A member writes their own id into another member's row | Allowed, and accepted by the key holder | Refused, as an update and as a forged insert |

### What changed in the engine

| # | Change | Fixes |
| --- | --- | --- |
| **O1** | A device's own write is never refused because its access ended | V1 |
| **O2** | The end of access is judged against the write's own time. An ended grant is kept (`latest`) for the writes made under it | V2 |
| **O3** | `owner`, `claim` and `rowIs` rules read the stored row. A second insert of a held row must also pass the update rule | V5, V7 |
| **O4** | The key holder answers every write it refuses for good with a correction, stamped after that write, that every device applies | V4, V5, V5b, V6 |
| **O5** | The overwrite a correction carries is judged by who wrote it, not by the table's rules for members | O4 on tables where the key holder's own role may not write |

A write made **after** access ended is still held by other devices until a renewal for its
author arrives. That is decision R-8, and it is unchanged: the option to apply and mark it is
not built.

### Decision R-9 · A write that some devices applied and others refuse

Built as option (b): the key holder corrects by itself.

| Option | How | Status |
| --- | --- | --- |
| (a) The app calls `correct` itself | As before | Still possible |
| (b) The key holder corrects by itself | When it refuses a write for good (a rule refused it, or its author had been removed), it signs a correction that puts the row back, or takes out a row it never held. It travels device to device like any write | **Built** |
| (c) Every device judges again when an earlier fact arrives | No key holder needed | Not built |

What (b) does not cover: a group cut off with no key holder among them keeps disagreeing until
one is in reach. With the key on an owner's phone in the room, that is at once. A device taking
back its **own** write when it hears an earlier fact is the smaller part of (c), and is not
built.

### Still to prove

Steps for the build sequence:

- **Other orders of arrival** for V4 to V6, by property test: every order ends in the same rows
  on every device. The tests run the orders shown.
- **The month at sea**, once R-8 is decided.
- **Radios.** V3 ran over in-process links. The same carry over Bluetooth has not run on
  hardware.
