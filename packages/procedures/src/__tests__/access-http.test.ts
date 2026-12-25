import { Temporal } from "@syncmesh/temporal";
import { createIdentity } from "@syncmesh/wire";
import { describe, expect, test } from "bun:test";

import { parseChallenge, proveDevice } from "../access/proof.js";
import { ask, enrol, prove, startSigning } from "./access-fixtures.js";

const PHONE = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 60 + i)).unwrap();
const OTHER = createIdentity(Uint8Array.from({ length: 32 }, (_, i) => 61 + i)).unwrap();

const as = (who: string) => ({ authorization: `Bearer ${who}` });

/** The challenge a refusal or an answer carries, as a device reads it. */
const challengeIn = async (answered: Response) =>
  // SAFETY: a JSON body, of which only the challenge is read, and that by the library's own parse
  parseChallenge(((await answered.json()) as { challenge?: object }).challenge);

describe("enrolment: a device proves the key its id names", () => {
  test("a signed-in member who names somebody else's device is signed nothing", async () => {
    const { server } = await startSigning();
    // Ada's phone enrols, as it does
    const hers = await enrol(server, PHONE, as("ada"));
    expect(hers.grant).toMatchObject({ account: "ada", device: PHONE.peerId });

    // Mal is a member too, and knows the phone's id: it is on every event the phone wrote
    const bare = await server.handler(ask({ device: PHONE.peerId }, as("mal")));
    expect(bare.status).toBe(428);
    const refused = await bare.clone().json();
    expect(refused).toMatchObject({ code: "ProofRequired" });
    expect(refused).not.toHaveProperty("access");
    // signing the server's challenge with a key of Mal's own proves that key, not the phone's
    const challenge = await challengeIn(bare);
    if (challenge === undefined) throw new Error("the refusal carried no challenge");
    const forged = proveDevice(OTHER, PHONE.peerId, challenge);
    const again = await server.handler(ask({ device: PHONE.peerId, proof: forged }, as("mal")));
    expect(again.status).toBe(428);
    // the phone is still Ada's, as every other device will judge its writes
    expect(server.$mesh.grants.latest(PHONE.peerId)?.account).toBe("ada");
    await server.close();
  });

  test("a proof made for one person's session is not one for another's", async () => {
    const { server } = await startSigning();
    // the phone's own proof, made while Ada was signed in on it
    const challenged = await server.handler(ask({ device: PHONE.peerId }, as("ada")));
    const challenge = await challengeIn(challenged);
    if (challenge === undefined) throw new Error("the refusal carried no challenge");
    const proof = proveDevice(PHONE, PHONE.peerId, challenge);
    // replayed by Mal, it signs nothing; presented by Ada, it is her phone
    const replayed = await server.handler(ask({ device: PHONE.peerId, proof }, as("mal")));
    expect(replayed.status).toBe(428);
    const own = await server.handler(ask({ device: PHONE.peerId, proof }, as("ada")));
    expect(own.status).toBe(200);
    await server.close();
  });

  test("a challenge is good for minutes, and an older proof is asked for again", async () => {
    let now = Temporal.Instant.from("2026-12-19T09:00:00Z");
    const { server } = await startSigning({ now: () => now });
    const challenged = await server.handler(ask({ device: PHONE.peerId }, as("ada")));
    const challenge = await challengeIn(challenged);
    if (challenge === undefined) throw new Error("the refusal carried no challenge");
    const proof = proveDevice(PHONE, PHONE.peerId, challenge);
    now = now.add({ hours: 1 });
    const late = await server.handler(ask({ device: PHONE.peerId, proof }, as("ada")));
    expect(late.status).toBe(428);
    // the refusal hands over a fresh one, so the device asks once more and no more than that
    const fresh = await challengeIn(late);
    if (fresh === undefined) throw new Error("the refusal carried no challenge");
    const renewed = await server.handler(
      ask({ device: PHONE.peerId, proof: proveDevice(PHONE, PHONE.peerId, fresh) }, as("ada")),
    );
    expect(renewed.status).toBe(200);
    // a challenge nobody at this server made is not one, whatever it says
    const invented = { ...fresh, nonce: "00".repeat(32) };
    const made = await server.handler(
      ask({ device: PHONE.peerId, proof: proveDevice(PHONE, PHONE.peerId, invented) }, as("ada")),
    );
    expect(made.status).toBe(428);
    await server.close();
  });

  test("a key held for one person is signed for nobody else, though it proves itself in their session", async () => {
    let now = Temporal.Instant.from("2026-12-19T09:00:00Z");
    const { server } = await startSigning({ now: () => now });
    await enrol(server, PHONE, as("ada"));
    // the same key, in Mal's session: an account switched on one copy with no sign-out between
    const asMal = () => prove(server, PHONE, {}, (question) => ask(question, as("mal")));
    const switched = await asMal();
    expect(switched.status).toBe(409);
    const refusal = await switched.json();
    expect(refusal).toMatchObject({ code: "DeviceOfAnother" });
    expect(refusal).not.toHaveProperty("access");
    expect(server.$mesh.grants.latest(PHONE.peerId)?.account).toBe("ada");
    // after her access has lapsed too: the key is still hers
    now = now.add({ hours: 8 * 24 });
    expect((await asMal()).status).toBe(409);
    expect(server.$mesh.grants.latest(PHONE.peerId)?.account).toBe("ada");
    // she is signed again as before, and a key of Mal's own is his
    expect((await enrol(server, PHONE, as("ada"))).grant.account).toBe("ada");
    expect((await enrol(server, OTHER, as("mal"))).grant.account).toBe("mal");
    await server.close();
  });

  test("a question that is not proven is told whose session its challenge is for", async () => {
    const { server } = await startSigning();
    const bare = await server.handler(ask({ device: PHONE.peerId }, as("mal")));
    expect(bare.status).toBe(428);
    expect(await bare.json()).toMatchObject({ code: "ProofRequired", user: { id: "mal" } });
    await server.close();
  });

  test("asking who is signed in names no device and needs no proof", async () => {
    const { server } = await startSigning();
    const who = await server.handler(ask({}, as("ada")));
    expect(who.status).toBe(200);
    expect(await who.json()).toMatchObject({ user: { id: "ada" }, withdrawn: false });
    await server.close();
  });
});
