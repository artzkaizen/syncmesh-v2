import type { PeerId } from "@syncmesh/kernel";
import type { Need } from "@syncmesh/transport";

import { NEEDS } from "@syncmesh/transport";
import { bytesToHex, hexToBytes, randomBytes, sha256 } from "@syncmesh/wire";

import type { BleAdvertisement } from "./radio.js";

import { base64ToBytes, bytesToBase64 } from "./base64.js";

/**
 * How a device says who it is before anyone has connected.
 *
 * **A peer id does not fit in an advertisement.** The whole payload is 31 bytes; the flags take
 * three and a 128-bit service UUID takes eighteen, which leaves ten for everything else — and a
 * peer id is 64 hex characters. So what travels is a *hint*: a few bytes made of the id and of a
 * salt that travels with them.
 *
 * **The salt is new every quarter of an hour, and it is why the hint cannot be followed.** The same
 * bytes in the air all day would be a name: whoever listens in two places knows that the same phone
 * was in both. A device that knows the peer id already makes the same hint of it and the salt, and
 * so knows whom it hears; anybody else reads noise that is different noise a while later. Nothing
 * about it goes by the clock, because a phone with a wrong one has to be found too.
 *
 * The hint is for two jobs and no others: telling one device from another during a scan, and
 * deciding which end dials. **Identity is never established here.** The bridge does that with
 * grants and signatures once a link exists, exactly as it does on every other transport, so a
 * hint that lies gets a session that goes nowhere rather than a peer that is believed.
 */

const SALT_BYTES = 2;
const MIXED_BYTES = 3;
/** What the device holds (`Neighbourhood.mark`), after the hint and no part of it. */
const MARK_BYTES = 1;
/** The salt and the three bytes made with it, as hex. Enough to separate the devices in a room, and it fits. */
export const HINT_CHARS = 2 * (SALT_BYTES + MIXED_BYTES);
/** The same as the name of a device: eight characters of base64. */
const NAME_CHARS = 8;

/** The first two bits of a salt say how the device stands with its links; the rest is random. */
const NEED_SHIFT = 6;

export const withNeed = (salt: Uint8Array, need: Need): Uint8Array => {
  const [first = 0, ...rest] = salt;
  return Uint8Array.of((first & 0x3f) | (NEEDS.indexOf(need) << NEED_SHIFT), ...rest);
};

/** How the device behind a hint stands with its links. */
export const needIn = (hint: string): Need =>
  NEEDS[(saltIn(hint)[0] ?? 0) >> NEED_SHIFT] ?? "wants";

export const newSalt = (): Uint8Array => randomBytes(SALT_BYTES);

const mixed = (what: string, salt: Uint8Array, bytes: number): Uint8Array =>
  sha256(Uint8Array.from([...salt, ...new TextEncoder().encode(what)])).subarray(0, bytes);

const saltIn = (hint: string): Uint8Array =>
  hexToBytes(hint.slice(0, 2 * SALT_BYTES)).unwrapOr(new Uint8Array(SALT_BYTES));

/** What a peer is called in the air under a salt. */
export const peerHint = (peer: PeerId, salt: Uint8Array = new Uint8Array(SALT_BYTES)): string =>
  bytesToHex(Uint8Array.from([...salt, ...mixed(peer, salt, MIXED_BYTES)]));

/** Whether a hint is of this peer, whichever salt it was made with. */
export const hintNames = (hint: string, peer: PeerId): boolean =>
  peerHint(peer, saltIn(hint)) === hint;

const asName = (said: Uint8Array): string =>
  bytesToBase64(said).replaceAll("+", "-").replaceAll("/", "_");

/**
 * The advertisement, in both places it can travel.
 *
 * The local name and the service data carry the same hint because the platforms disagree about
 * which survives: iOS does not surface service data from every advertiser, and Android has no name
 * to give but the phone's own. Writing both and reading either is cheaper than being wrong about
 * which platform is on the other side.
 *
 * **The budget is why the name carries no marker of its own.** Flags take three bytes and the
 * service UUID eighteen, leaving ten — and a name costs two of those for its header. Eight
 * characters is exactly what remains. A prefix saying "this one is ours" would not fit, and
 * would say nothing anyway: the scan filters on the service UUID, so everything it reports is
 * already advertising this service. The service data travels in the scan response, which is a
 * second payload of the same size.
 */
export const advertisement = (
  peer: PeerId,
  serviceUuid: string,
  {
    group,
    salt,
    mark = 0,
  }: {
    readonly group?: string | undefined;
    readonly salt?: Uint8Array;
    readonly mark?: number;
  } = {},
) => {
  const hint = peerHint(peer, salt);
  const tag = group === undefined ? [] : groupTag(group, saltIn(hint));
  const said = Uint8Array.from([...hexToBytes(hint).unwrap(), mark]);
  return {
    serviceUuids: [serviceUuid],
    localName: asName(said),
    serviceDataBase64: {
      [serviceUuid]: bytesToBase64(Uint8Array.from([...said, ...tag])),
    },
  };
};

/** Four bytes of group, after the six of the hint — the scan response has seven to spare. */
export const GROUP_TAG_BYTES = 4;

/**
 * Which fleet an advertisement belongs to, in four bytes, made with the hint's salt so that a fleet
 * cannot be followed either.
 *
 * **This is the only question a BLE advertisement has room to answer usefully.** It cannot name
 * a peer, and a hint cannot be refused on, because a device with no grant yet must stay dialable:
 * that is the join corridor, and from a hint you cannot tell "another company's phone" from "one of
 * ours, about to ask for a grant". A group can be refused on, because a device of ours carries the
 * group from config before it carries any credential.
 *
 * `group` is an optimization and not a security control — anyone can put any four bytes in the
 * air. A collision costs one dial.
 */
export const groupTag = (group: string, salt: Uint8Array): Uint8Array =>
  mixed(group, salt, GROUP_TAG_BYTES);

/** The bytes an advertisement carries beside the service, where the platform hands them over. */
const serviceBytes = (
  advert: Pick<BleAdvertisement, "serviceDataBase64">,
  serviceUuid: string,
): Uint8Array | undefined => {
  const data = advert.serviceDataBase64?.[serviceUuid];
  return data === undefined ? undefined : base64ToBytes(data).unwrapOr(undefined);
};

/**
 * Whether an advertisement is one of ours, when it says.
 *
 * Abstains rather than refuses when it does not: a device in no fleet yet advertises none, and a
 * platform that surfaces only the local name drops the field entirely. Refusing on a field that
 * may simply not have arrived would make a working fleet invisible to itself. With no group of
 * our own, every fleet is ours.
 */
export const inFleet = (
  advert: Pick<BleAdvertisement, "serviceDataBase64">,
  group: string | undefined,
  serviceUuid: string,
): boolean => {
  if (group === undefined) return true;
  const bytes = serviceBytes(advert, serviceUuid);
  const at = SALT_BYTES + MIXED_BYTES + MARK_BYTES;
  if (bytes === undefined || bytes.length < at + GROUP_TAG_BYTES) return true;
  const ours = groupTag(group, bytes.subarray(0, SALT_BYTES));
  return ours.every((byte, n) => byte === bytes[at + n]);
};

/** What an advertisement says of its device, from whichever field arrived. */
const saidIn = (
  advert: Pick<BleAdvertisement, "localName" | "serviceDataBase64">,
  serviceUuid: string,
): Uint8Array | undefined => {
  const name = advert.localName;
  const named =
    name?.length === NAME_CHARS
      ? base64ToBytes(name.replaceAll("-", "+").replaceAll("_", "/")).unwrapOr(undefined)
      : undefined;
  const said = serviceBytes(advert, serviceUuid) ?? named;
  return said !== undefined && said.length >= SALT_BYTES + MIXED_BYTES + MARK_BYTES
    ? said
    : undefined;
};

/** The hint a scan result carries; `undefined` for anyone else's. */
export const hintFrom = (
  advert: Pick<BleAdvertisement, "localName" | "serviceDataBase64">,
  serviceUuid: string,
): string | undefined => {
  const said = saidIn(advert, serviceUuid);
  return said && bytesToHex(said.subarray(0, SALT_BYTES + MIXED_BYTES));
};

/** What the device behind it holds, in one byte. */
export const markIn = (
  advert: Pick<BleAdvertisement, "localName" | "serviceDataBase64">,
  serviceUuid: string,
): number | undefined => saidIn(advert, serviceUuid)?.[SALT_BYTES + MIXED_BYTES];
