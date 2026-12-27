export { InvalidHex, bytesEqual, bytesToHex, hexToBytes } from "./hex.js";
export type { CborKey, CborValue } from "./cbor.js";
export { compareKeys, encodeCbor } from "./cbor.js";
export { MalformedCbor, decodeCbor } from "./cbor-decode.js";
export type { WireMedia } from "./json.js";
export {
  MalformedJson,
  UnreadableJson,
  deserialize,
  fromJson,
  negotiate,
  serialize,
  toJson,
} from "./json.js";
export { isBoolean, isNumber, isSafeNonNegative, isString } from "./cbor-guards.js";
export { MalformedRow, cellFromCbor, cellToCbor, rowFromCbor, rowToCbor } from "./row-codec.js";
export {
  MalformedRecord,
  decodeRecord,
  encodeRecord,
  packRecord,
  unpackRecord,
} from "./record-codec.js";
export type { PageCheckpoint, PageDocs, SnapshotPage } from "./snapshot-codec.js";
export {
  MalformedSnapshot,
  decodeSnapshotPage,
  decodeSnapshotRows,
  encodeSnapshotPage,
  encodeSnapshotRows,
} from "./snapshot-codec.js";
export type { Identity } from "./identity.js";
export { InvalidSeed, SEED_LENGTH, createIdentity, verify } from "./identity.js";
export { decodeEventCore, encodeEventCore } from "./event-codec.js";
export { MalformedEvent } from "./malformed-event.js";
export {
  DOC,
  ID16_LENGTH,
  MalformedDoc,
  wireActionId,
  deriveLineage,
  docChangeId,
  docDataToCbor,
  docFromCbor,
} from "./doc-codec.js";
export type { DocCheckpoint, SignedCheckpoint } from "./checkpoint-codec.js";
// checkpoint.ts (row snapshot pages) already owns the bare names; the doc-checkpoint
// errors ride aliased until the two systems are unified.
export {
  BadCheckpointSignature as DocBadCheckpointSignature,
  MalformedCheckpoint as DocMalformedCheckpoint,
  decodeCheckpoint,
  decodeCheckpointCore,
  encodeCheckpointCore,
  signCheckpoint,
} from "./checkpoint-codec.js";
export type { SignedEvent, VerifiedEvent, WireError } from "./envelope.js";
export {
  BadSignature,
  MalformedEnvelope,
  decodeAndVerify,
  isRelayable,
  relayEnvelope,
  outgoingEvent,
  signEvent,
  splitEnvelope,
} from "./envelope.js";
export type { Presence, VerifiedPresence } from "./presence-codec.js";
export {
  MalformedPresence,
  decodeAndVerifyPresence,
  decodePresenceCore,
  encodePresenceCore,
  signPresence,
} from "./presence-codec.js";
export type { FeedCertificate, FeedChunk, FeedHead } from "./feed.js";
export {
  BrokenFeed,
  GENESIS,
  advanceFeed,
  certificateHolds,
  certifyFeed,
  chunkFrom,
  feedCertificateCore,
  parseFeedHead,
  verifyChunk,
} from "./feed.js";
export type { Claims } from "./claims-codec.js";
export { equalClaims } from "./claims-codec.js";
export type { GrantOrigin, GrantReader, SignedRecord } from "./grant-bundle.js";
export {
  deviceRecord,
  joinGrant,
  keyRecords,
  mergeGrantWires,
  readGrantOrigin,
  sliceGrant,
  splitGrant,
} from "./grant-bundle.js";
export type { BelievedKeys, RetiredKey, ServerKeyRecord, SigningKeyRecord } from "./key-chain.js";
export { followKeys, signServerKey, signSigningKey, signingKeyCore } from "./key-chain.js";
export type { EndedOwner, GroupKeys, GroupName, GroupOwner, SharedBefore } from "./group-keys.js";
export { groupRecords, readGroups, signEndedOwner, signGroupOwner } from "./group-keys.js";
export { isKeyRecord } from "./key-fields.js";
export type { GrantRequest } from "./grant-issue.js";
export { issueGrant } from "./grant-issue.js";
export type { GrantRecord, GrantScope, PastStanding, Standing } from "./grant-record.js";
export {
  GRANT_VERSION,
  MalformedGrant,
  decodeGrantRecord,
  encodeGrantRecord,
} from "./grant-record.js";
export type { Grant, GrantEntry, GrantError, WrappedKey } from "./grant.js";
export {
  BadGrantSignature,
  GrantExpired,
  grantAt,
  openGrant,
  parseGrant,
  grantIn,
  partitionPrincipal,
  standingsAt,
  unreadRecord,
  verifyGrant,
} from "./grant.js";
export type { AccountCore, LinkError } from "./account.js";
export {
  BadLinkSignature,
  MalformedLink,
  encodeAccountCore,
  signLink,
  verifyLink,
} from "./account.js";
export type { GrantRegistry, GrantRegistryOptions } from "./grant-registry.js";
export { createGrantRegistry, heldGrantWire } from "./grant-registry.js";
export type {
  CheckpointCertificate,
  CheckpointError,
  CheckpointRequest,
  CheckpointRow,
} from "./checkpoint.js";
export {
  BadCheckpointSignature,
  CHECKPOINT_VERSION,
  CheckpointMismatch,
  MalformedCheckpoint,
  UnknownCheckpointVersion,
  checkpointHash,
  snapshotHash,
  encodeCheckpoint,
  issueCheckpoint,
  verifyCheckpoint,
} from "./checkpoint.js";
export type {
  CustodyReceipt,
  QuarantineReason,
  ReceiptError,
  ReceiptRequest,
  RefusalReceipt,
  RefusalRequest,
} from "./receipt.js";
export {
  BadReceiptSignature,
  MalformedReceipt,
  encodeReceipt,
  encodeRefusal,
  issueReceipt,
  issueRefusal,
  isQuarantineReason,
  verifyReceipt,
  verifyRefusal,
} from "./receipt.js";
export type { Answer, AnswerRequest, AnswerVerdict } from "./answer.js";
export { issueAnswer, verifyAnswer } from "./answer.js";
export { blankRulesOut, contentHash, issueBlank, sameContent, touchedRows } from "./blank.js";
export type { ContentKey, EventCrypto, KeyEpoch } from "./sealing.js";
export {
  CONTENT_KEY_BYTES,
  FIRST_EPOCH,
  SealFailed,
  payloadEpoch,
  newContentKey,
  openPayload,
  sealPayload,
  unwrapKey,
  wrapKey,
} from "./sealing.js";
export type { FileSeal } from "./sealed-file.js";
export { FILE_SEAL_BYTES, sealFile } from "./sealed-file.js";
export type { KeyRing } from "./keyring.js";
export { createKeyRing } from "./keyring.js";
export type { HeldKey, PartitionKeys, PartitionKeysOptions } from "./partition-keys.js";
export { createPartitionKeys } from "./partition-keys.js";

export type { Entropy } from "./entropy.js";
export { NoSecureRandomness, randomBytes, supplyEntropy } from "./entropy.js";
export { supplySigner, type Signer } from "./signing.js";
export type {
  CryptoKeyHolder,
  KeyStoreFactory,
  SecretStore,
  SecretStoreVaultOptions,
  SeedVault,
} from "./vault.js";
export {
  PLAINTEXT_VAULT,
  VAULT_KIND,
  createIndexedDbKeyHolder,
  createKeyVault,
  createPlaintextVault,
  createSecretStoreVault,
  createWebCryptoVault,
  parseSealedText,
  platformVault,
  sealChecked,
  sealedText,
} from "./vault.js";
export {
  LocalProtectionError,
  durablePartitionKeys,
  provisionLocalKey,
  openLocalProtection,
  type EpochStore,
  type LocalProtection,
} from "./local-protection.js";
export { sha256, supplyBulkCrypto, xchacha, type BulkCrypto, type Hasher } from "./bulk.js";
