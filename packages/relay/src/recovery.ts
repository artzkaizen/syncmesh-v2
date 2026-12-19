import type { Engine, NoticeTarget } from "@syncmesh/engine";
import type { TransportContext } from "@syncmesh/transport";
import type { Identity } from "@syncmesh/wire";

import {
  NOTICE_LIFETIME,
  NoticeRejected,
  applyNotice,
  noticeChallenge,
  openNotice,
  proveNotice,
} from "@syncmesh/engine";
import { Result } from "@syncmesh/result";
import { Temporal, durationMs } from "@syncmesh/temporal";
import { bytesToHex, encodeCbor, verify, randomBytes, hexToBytes } from "@syncmesh/wire";

export const AUTHORITY_UNAVAILABLE = "Workspace authority unavailable";
export const ACCESS_ENDED = "Workspace access ended";

/** A separate, pinned authority route. Lock synchronously even if the authority is offline. */
export interface NoticeRecovery {
  /** Trusted enrollment binding for this device and partition. */
  readonly target: NoticeTarget;
  /** Pinned HTTPS route serving this target. */
  readonly endpoint: string;
  /** Synchronously end the generation before retrieving a notice. */
  readonly lock: (reason: "relay") => void;
  /** Refresh an expired authority grant through the host's authenticated grant service. */
  readonly refreshAuthority?: () => Promise<void>;
  /** True when this notice caused a new fold. Neither outcome grants access. */
  readonly onRecovered?: (folded: boolean) => void;
  /** Schedule a fresh attempt here if notice recovery failed. */
  readonly onError: (cause: unknown) => void;
}

const requestProof = (target: NoticeTarget, id: string, window: string) =>
  encodeCbor([
    "syncmesh/notice/challenge/2",
    target.authority,
    target.device,
    target.partition,
    id,
    window,
  ]);
type Challenge = ReturnType<ReturnType<typeof noticeChallenge>["unwrap"]>;

/**
 * HEAD supplies the authority clock and handler identity without reserving a challenge.
 * Keep consumed IDs until their signed request windows have expired.
 */
export function noticeEndpoint(
  engine: Engine,
  signer: Identity,
  target: NoticeTarget,
  now = () => Temporal.Now.instant(),
) {
  const instance = bytesToHex(randomBytes(32)) + "/";
  const pending = new Map<string, Challenge>();
  const headers = { "Cache-Control": "no-store", "Content-Type": "application/octet-stream" };
  const refuse = (status: number) => new Response(null, { status, headers });
  const device = hexToBytes(target.device);
  const issue = (request: Request, id: string, instant: Temporal.Instant) => {
    const window = request.headers.get("Syncmesh-Window") ?? "";
    const started = Number(window.slice(instance.length));
    const age = instant.epochMilliseconds - started;
    if (
      !window.startsWith(instance) ||
      !Number.isSafeInteger(started) ||
      age < 0 ||
      age >= durationMs(NOTICE_LIFETIME)
    )
      return refuse(403);
    const proof = hexToBytes(request.headers.get("Syncmesh-Proof") ?? "");
    if (
      device.isErr() ||
      device.value.length !== 32 ||
      proof.isErr() ||
      proof.value.length !== 64 ||
      !verify(requestProof(target, id, window), proof.value, device.value)
    )
      return refuse(403);
    if (pending.has(id)) return refuse(409);
    if (pending.size >= 64) return refuse(429);
    const challenge = noticeChallenge(engine, signer, target, now);
    if (challenge.isErr()) return refuse(503);
    pending.set(id, challenge.value);
    return new Response(challenge.value.nonce.slice(), { headers });
  };
  return async (request: Request) => {
    const instant = now();
    for (const [id, challenge] of pending)
      if (Temporal.Instant.compare(challenge.expires, instant) <= 0) pending.delete(id);
    if (request.method === "HEAD")
      return new Response(null, {
        headers: { ...headers, "Syncmesh-Window": instance + instant.epochMilliseconds },
      });
    const id = request.headers.get("Syncmesh-Request") ?? "";
    if (!/^[a-f0-9]{64}$/.test(id)) return refuse(403);
    if (request.method === "GET") return issue(request, id, instant);
    const challenge = pending.get(id);
    if (!challenge || request.method !== "POST") return refuse(403);
    if (request.headers.get("Content-Length") !== "64") return refuse(400);
    const answer = await challenge.answer(new Uint8Array(await request.arrayBuffer()));
    if (answer.isErr()) return refuse(answer.error.retryable ? 503 : 403);
    return answer.value ? new Response(answer.value.slice(), { headers }) : refuse(204);
  };
}

/** Retries use a fresh nonce. A missing or duplicate notice never authorizes reconnection. */
export async function recoverNotice(
  context: Pick<TransportContext, "identity" | "engine">,
  options: NoticeRecovery,
) {
  return Result.tryPromise({
    try: async () => {
      const { identity, engine } = context;
      const { endpoint, target } = options;
      options.lock("relay");
      const url = new URL(endpoint);
      if (
        url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      )
        throw new TypeError("Notice recovery requires HTTPS");
      const attempt = () => retrieve(url, identity, target);
      const first = await Result.tryPromise({ try: attempt, catch: (cause) => cause });
      // A dropped response consumes its challenge. Repeat the exchange once, never the proof.
      if (
        first.isErr() &&
        !(
          first.error instanceof TypeError ||
          (first.error instanceof DOMException && first.error.name === "TimeoutError")
        )
      )
        throw first.error;
      const wire = first.isErr() ? await attempt() : first.value;
      await options.refreshAuthority?.();
      const applied = (await applyNotice(engine, target, wire)).unwrap();
      options.onRecovered?.(applied);
      return applied;
    },
    catch: (cause) => new NoticeRejected({ message: "Notice recovery failed", cause }),
  });
}

async function retrieve(url: URL, identity: Identity, target: NoticeTarget) {
  const request = {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(durationMs(NOTICE_LIFETIME)),
  } as const;
  const preflight = await fetch(url, { ...request, method: "HEAD" });
  const window = preflight.headers.get("Syncmesh-Window");
  if (preflight.status >= 500) throw new TypeError("Authority temporarily unavailable");
  if (!preflight.ok || !window) throw new RangeError("Notice request window unavailable");
  const id = bytesToHex(randomBytes(32));
  const challenge = await fetch(url, {
    ...request,
    headers: {
      "Syncmesh-Request": id,
      "Syncmesh-Window": window,
      "Syncmesh-Proof": bytesToHex(identity.sign(requestProof(target, id, window))),
    },
  });
  if (challenge.status >= 500) throw new TypeError("Authority temporarily unavailable");
  if (challenge.status !== 200) throw new RangeError("Notice challenge unavailable");
  const nonce = new Uint8Array(await challenge.arrayBuffer());
  const proof = proveNotice(identity, target, nonce).unwrap();
  const response = await fetch(url, {
    ...request,
    method: "POST",
    headers: { "Syncmesh-Request": id },
    body: proof.slice(),
  });
  if (response.status >= 500) throw new TypeError("Authority temporarily unavailable");
  if (response.status !== 200) throw new RangeError("No current notice available");
  return openNotice(identity, target, nonce, new Uint8Array(await response.arrayBuffer())).unwrap();
}

/** A confirmed denial never resumes the data transport, even when notice retrieval fails. */
export async function recoverDenied(context: TransportContext, options: NoticeRecovery) {
  const result = await recoverNotice(context, options);
  if (result.isErr()) options.onError(result.error);
}
