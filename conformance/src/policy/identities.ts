/** Who writes in the policy vectors. Fixed seeds, so every signature is deterministic. */
import { createIdentity } from "@syncmesh/wire";

const seed = (start: number) => Uint8Array.from({ length: 32 }, (_, i) => (start + i) % 256);
export const ISSUER = createIdentity(seed(1)).unwrap();
export const AUTHORITY = createIdentity(seed(33)).unwrap();
export const DEVICE = createIdentity(seed(65)).unwrap();
export const ADMIN = createIdentity(seed(97)).unwrap();
export const MEMBER = createIdentity(seed(129)).unwrap();
export const VIEWER = createIdentity(seed(161)).unwrap();
export const STRANGER = createIdentity(seed(193)).unwrap();
export const OUTSIDER = createIdentity(seed(225)).unwrap();
export const REVOKED = createIdentity(seed(17)).unwrap();
export const LEAD = createIdentity(seed(49)).unwrap();
/** A device whose grant ended two hours before `NOW`. */
export const ENDED = createIdentity(seed(145)).unwrap();
/** Admin of `org:acme` and member of `org:gamma`: one device, a role in each. */
export const SPLIT = createIdentity(seed(209)).unwrap();
/** Admin of `org:acme` until half an hour before `NOW`, and a member since. */
export const LOWERED = createIdentity(seed(3)).unwrap();
/** Member of `org:acme` until half an hour before `NOW`, and an admin since. */
export const RAISED = createIdentity(seed(7)).unwrap();
/** Left `org:acme` half an hour before `NOW`, and is still in `org:gamma`. */
export const LEFT = createIdentity(seed(5)).unwrap();
/** An admin of `org:acme` and of every workspace in it. */
export const OVERSEER = createIdentity(seed(11)).unwrap();
/** Member of one workspace of `org:acme`. */
export const WRITER = createIdentity(seed(13)).unwrap();
export const ACCOUNT = createIdentity(seed(81)).unwrap();
export const LINKED = createIdentity(seed(113)).unwrap();
