import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

/** A password proved to Postgres as it asks by default (SCRAM-SHA-256), for what speaks to it by hand. */
const text = new TextDecoder();
const hmac = (key: Uint8Array, said: string) => createHmac("sha256", key).update(said).digest();

/** One message of the kind that answers a question about a password. */
const answer = (body: Uint8Array): Uint8Array => {
  const message = new Uint8Array(5 + body.length);
  message[0] = 0x70; // 'p'
  new DataView(message.buffer).setUint32(1, 4 + body.length);
  message.set(body, 5);
  return message;
};

/**
 * What to say to each message Postgres sends about a password; `undefined` where it wants no
 * answer. It throws where Postgres asks in another way, which is better than waiting for good.
 */
export const createSignIn = (password: string) => {
  const nonce = randomBytes(18).toString("base64");
  const first = `n=,r=${nonce}`;
  return (message: Uint8Array): Uint8Array | undefined => {
    const asked = new DataView(message.buffer, message.byteOffset + 5, 4).getUint32(0);
    if (asked === 0 || asked === 12) return undefined;
    if (asked === 10) {
      const said = Buffer.from(`n,,${first}`);
      const size = Buffer.alloc(4);
      size.writeUInt32BE(said.length);
      return answer(Buffer.concat([Buffer.from("SCRAM-SHA-256\0"), size, said]));
    }
    if (asked !== 11)
      throw new Error(`Postgres asks for a password in a way this does not know: ${String(asked)}`);
    const challenge = text.decode(message.subarray(9));
    const part = (name: string) =>
      challenge
        .split(",")
        .find((each) => each.startsWith(`${name}=`))
        ?.slice(2) ?? "";
    const salted = pbkdf2Sync(
      password,
      Buffer.from(part("s"), "base64"),
      Number(part("i")),
      32,
      "sha256",
    );
    const key = hmac(salted, "Client Key");
    const last = `c=biws,r=${part("r")}`;
    const signature = hmac(
      createHash("sha256").update(key).digest(),
      `${first},${challenge},${last}`,
    );
    const proof = key.map((byte, at) => byte ^ (signature[at] ?? 0));
    return answer(Buffer.from(`${last},p=${Buffer.from(proof).toString("base64")}`));
  };
};
