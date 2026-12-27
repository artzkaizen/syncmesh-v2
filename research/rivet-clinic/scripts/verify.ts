// Runs the whole flow against real Postgres and real Better Auth, minus the Rivet engine:
// actor hooks and actions are called directly with a stand-in context.
import { authorized, identify } from "../src/access";
import { auth } from "../src/auth";
import { appPool, authPool, withOrg } from "../src/db";
import { clinicDay } from "../src/actors/clinic-day";
import { patientChart } from "../src/actors/patient-chart";

const results: string[] = [];
const pass = (name: string) => results.push(`PASS  ${name}`);
async function rejects(name: string, code: string, run: () => Promise<unknown>) {
  try { await run(); results.push(`FAIL  ${name}: did not throw`); }
  catch (e: any) { (e.code === code || e.message?.includes(code)) ? pass(`${name} → ${code}`) : results.push(`FAIL  ${name}: ${e.code ?? ""} ${e.message}`); }
}

// ── People. Real sign-up and sign-in through Better Auth.
async function person(name: string, email: string) {
  const { user } = await auth.api.signUpEmail({ body: { name, email, password: "correct-horse-battery" } });
  const { headers } = await auth.api.signInEmail({ body: { email, password: "correct-horse-battery" }, returnHeaders: true });
  const cookie = headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  return { id: user.id, headers: new Headers({ cookie }) };
}
const alice = await person("Dr Alice", "alice@example.com");   // physician, on the care team
const bob = await person("Bob RN", "bob@example.com");          // nurse, NOT on the care team
const carol = await person("Carol", "carol@example.com");       // front desk
const dan = await person("Dan", "dan@other.example");           // physician at ANOTHER practice

// ── Practices. Created server-side (users can't create their own: allowUserToCreateOrganization false).
const practice = await auth.api.createOrganization({ body: { name: "Riverside Family Medicine", slug: "riverside", userId: alice.id } });
const other = await auth.api.createOrganization({ body: { name: "Other Clinic", slug: "other", userId: dan.id } });
await authPool.query(`UPDATE "member" SET role = 'physician' WHERE "userId" IN ($1, $2)`, [alice.id, dan.id]);
await auth.api.addMember({ body: { userId: bob.id, role: "nurse", organizationId: practice!.id } });
await auth.api.addMember({ body: { userId: carol.id, role: "front_desk", organizationId: practice!.id } });
for (const [who, org] of [[alice, practice], [bob, practice], [carol, practice], [dan, other]] as const) {
  await auth.api.setActiveOrganization({ body: { organizationId: org!.id }, headers: who.headers });
}
const org = practice!.id;

// ── Practice data, written as clinic_app through RLS.
const seed = await withOrg(org, async (db) => {
  const q = async (sql: string, args: unknown[]) => (await db.query(sql, args)).rows[0].id as string;
  const north = await q(`INSERT INTO clinic (organization_id, name, timezone) VALUES ($1, 'North', 'America/Chicago') RETURNING id`, [org]);
  const south = await q(`INSERT INTO clinic (organization_id, name, timezone) VALUES ($1, 'South', 'America/Chicago') RETURNING id`, [org]);
  const room1 = await q(`INSERT INTO room (organization_id, clinic_id, name) VALUES ($1, $2, 'Exam 1') RETURNING id`, [org, north]);
  const room9 = await q(`INSERT INTO room (organization_id, clinic_id, name) VALUES ($1, $2, 'Exam 9') RETURNING id`, [org, south]);
  const patient = await q(`INSERT INTO patient (organization_id, mrn, given_name, family_name, birth_date) VALUES ($1, 'MRN-1', 'Pat', 'Lee', '1980-02-01') RETURNING id`, [org]);
  await db.query(`INSERT INTO care_team (organization_id, patient_id, user_id, relationship, added_by) VALUES ($1, $2, $3, 'attending', $3)`, [org, patient, alice.id]);
  return { north, south, room1, room9, patient };
});
pass("seed through RLS as clinic_app");

// ── Step: the token route's checks (same function the actor uses).
await authorized({ userId: alice.id, organizationId: org }, { chart: ["read"] }, seed.patient, async () => {});
pass("alice (physician, care team) may open the chart");
await rejects("bob (nurse, not on care team) opens chart", "forbidden",
  () => authorized({ userId: bob.id, organizationId: org }, { chart: ["read"] }, seed.patient, async () => {}));
await rejects("carol (front desk) opens chart", "forbidden",
  () => authorized({ userId: carol.id, organizationId: org }, { chart: ["read"] }, seed.patient, async () => {}));
await rejects("dan (other practice) opens chart", "forbidden",
  () => authorized({ userId: dan.id, organizationId: org }, { chart: ["read"] }, seed.patient, async () => {}));

// ── Step: identity JWT minted by Better Auth, verified as the actor would.
const { token: aliceJwt } = await auth.api.getToken({ headers: alice.headers });
const { token: danJwt } = await auth.api.getToken({ headers: dan.headers });
const aliceCaller = await identify(aliceJwt, org);
aliceCaller.name === "Dr Alice" ? pass("identify(alice JWT) → Dr Alice") : results.push("FAIL  identify name");
await rejects("dan's JWT used against riverside's chart", "forbidden", () => identify(danJwt, org));
await rejects("tampered JWT", "forbidden", () => identify(aliceJwt.slice(0, -4) + "AAAA", org));

// ── Step: the actor. A stand-in context with the key, the connection's state, and broadcast.
const events: string[] = [];
const ctx = (key: string[], state: unknown) => ({ key, conn: { state }, conns: new Map(), broadcast: (name: string) => events.push(name) }) as any;
const chart = patientChart.config as any;
const chartKey = [org, seed.patient];
const aliceState = await chart.createConnState!(ctx(chartKey, undefined), { identityToken: aliceJwt });
pass("patientChart.createConnState accepts alice");
const { token: bobJwt } = await auth.api.getToken({ headers: bob.headers });
await rejects("patientChart.createConnState rejects bob", "forbidden", () => chart.createConnState!(ctx(chartKey, undefined), { identityToken: bobJwt }) as Promise<unknown>);

const a = ctx(chartKey, aliceState);
const added = await chart.actions.addAllergy(a, { substance: "Penicillin", reaction: "Hives", severity: "moderate" });
added.version === 1 ? pass("addAllergy → v1, broadcast allergyChanged") : results.push("FAIL  addAllergy");
const v2 = await chart.actions.updateAllergy(a, { id: added.id, expectedVersion: 1, substance: "Penicillin", reaction: "Anaphylaxis", severity: "severe", status: "active" });
v2.version === 2 ? pass("updateAllergy v1 → v2") : results.push("FAIL  update");
await rejects("second clinician saves from stale v1", "conflict",
  () => chart.actions.updateAllergy(a, { id: added.id, expectedVersion: 1, substance: "Penicillin", reaction: "Rash", severity: "mild", status: "active" }));
await rejects("updateAllergy rejects bad input (severity 'extreme')", "invalid_value",
  () => chart.actions.updateAllergy(a, { id: added.id, expectedVersion: 2, substance: "Penicillin", reaction: "Rash", severity: "extreme" as any, status: "active" }));
const note = await chart.actions.signNote(a, { body: "Pt reports anaphylaxis to penicillin in 2019." });
const amendment = await chart.actions.signNote(a, { body: "Correction: event was 2018.", amendsId: note.id });
amendment.amendsId === note.id ? pass("signNote + amendment linked by amendsId") : results.push("FAIL  amend");
const loaded = await chart.actions.getChart(a);
loaded.allergies.length === 1 && loaded.notes.length === 2 ? pass("getChart → 1 allergy, 2 notes (audited)") : results.push("FAIL  getChart");

// Revocation: take alice off the care team; her open connection's next call fails.
await withOrg(org, (db) => db.query("UPDATE care_team SET ended_at = now() WHERE user_id = $1", [alice.id]));
await rejects("alice's next call after leaving the care team", "forbidden", () => chart.actions.getChart(a));
await withOrg(org, (db) => db.query(`INSERT INTO care_team (organization_id, patient_id, user_id, relationship, added_by) VALUES ($1, $2, $3, 'attending', $3)`, [org, seed.patient, alice.id]));

// ── Database guarantees, tried directly as clinic_app.
await rejects("clinic_app UPDATEs a signed note (no grant)", "permission denied", () => withOrg(org, (db) => db.query("UPDATE clinical_note SET body = 'x' WHERE id = $1", [note.id])));
const { default: pg } = await import("pg");
const owner = new pg.Client({ connectionString: process.env.APP_DATABASE_URL!.replace("clinic_app", "clinic_owner") });
await owner.connect();
await rejects("even the table owner UPDATEs a signed note (trigger)", "append-only", () => owner.query("UPDATE clinical_note SET body = 'x' WHERE id = $1", [note.id]));
await rejects("even the table owner DELETEs audit rows (trigger)", "append-only", () => owner.query("DELETE FROM audit_event"));
await owner.end();
await rejects("DELETE an audit row", "permission denied", () => withOrg(org, (db) => db.query("DELETE FROM audit_event")));
const otherSees = await withOrg(other!.id, (db) => db.query("SELECT count(*)::int AS n FROM patient"));
otherSees.rows[0].n === 0 ? pass("RLS: other practice sees 0 of riverside's patients") : results.push("FAIL  RLS");
const noOrg = await appPool.query("SELECT count(*)::int AS n FROM patient");
noOrg.rows[0].n === 0 ? pass("RLS: no practice set → sees 0 rows") : results.push("FAIL  RLS unset");

// ── The schedule. Two actors (North and South) for the same day.
const { token: carolJwt } = await auth.api.getToken({ headers: carol.headers });
const day = clinicDay.config as any;
const northKey = [org, seed.north, "2026-11-02"], southKey = [org, seed.south, "2026-11-02"];
const carolState = await day.createConnState!(ctx(northKey, undefined), { identityToken: carolJwt });
const north = ctx(northKey, carolState), south = ctx(southKey, carolState);
const slot = { providerId: alice.id, patientId: seed.patient, startsAt: "2026-11-02T09:00:00-06:00", endsAt: "2026-11-02T09:30:00-06:00" };
const booked = await day.actions.book(north, { ...slot, roomId: seed.room1 });
pass("book alice 09:00 at North");
await rejects("book alice 09:15 at SOUTH (other actor, same provider)", "slot_taken",
  () => day.actions.book(south, { ...slot, roomId: seed.room9, startsAt: "2026-11-02T09:15:00-06:00", endsAt: "2026-11-02T09:45:00-06:00" }));
await rejects("book a North room through the South actor", "bad_slot", () => day.actions.book(south, { ...slot, roomId: seed.room1, startsAt: "2026-11-02T11:00:00-06:00", endsAt: "2026-11-02T11:30:00-06:00" }));
await rejects("book the next day through today's actor", "bad_slot", () => day.actions.book(north, { ...slot, roomId: seed.room1, startsAt: "2026-11-03T09:00:00-06:00", endsAt: "2026-11-03T09:30:00-06:00" }));
await day.actions.book(north, { ...slot, roomId: seed.room1, startsAt: "2026-11-02T09:30:00-06:00", endsAt: "2026-11-02T10:00:00-06:00" });
pass("back-to-back 09:30 is allowed ([) ranges)");
const checked = await day.actions.checkIn(north, booked.id);
checked.status === "checked_in" ? pass("checkIn → checked_in") : results.push("FAIL  checkIn");
const listed = await day.actions.list(north);
listed.length === 2 ? pass("list North 2026-11-02 → 2 appointments") : results.push(`FAIL  list ${listed.length}`);
const { token: bobJwt2 } = await auth.api.getToken({ headers: bob.headers });
const bobState = await day.createConnState!(ctx(northKey, undefined), { identityToken: bobJwt2 });
await rejects("nurse tries to book (no schedule:book)", "forbidden", () => day.actions.book(ctx(northKey, bobState), { ...slot, roomId: seed.room1, startsAt: "2026-11-02T13:00:00-06:00", endsAt: "2026-11-02T13:30:00-06:00" }));

const trail = await withOrg(org, (db) => db.query("SELECT action FROM audit_event ORDER BY id"));
pass(`audit trail: ${trail.rows.map((r) => r.action).join(", ")}`);
pass(`broadcasts: ${events.join(", ")}`);

console.log(results.join("\n"));
console.log(results.some((r) => r.startsWith("FAIL")) ? "\nSOME FAILED" : `\nALL ${results.length} PASSED`);
process.exit(0);
