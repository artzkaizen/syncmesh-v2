import type { PeerId, SeqNum } from "@syncmesh/kernel";
import type { AuthUser, CallOptions, CallOutcome } from "@syncmesh/procedures";
import type { Change, DeviceId } from "@syncmesh/procedures/device";
import type { Operation, ServerStatus } from "@syncmesh/procedures/internal";
import type { OperationRow, VouchRow } from "@syncmesh/storage";

import { noteRemoteAddress } from "@syncmesh/procedures";
import { remoteAddress } from "@syncmesh/procedures/internal";

/**
 * What the processes of one server ask of the one that runs sync, and what it answers.
 *
 * @module
 */

type HeaderList = readonly (readonly [name: string, value: string])[];

/** A caller's request as it arrived at the process they called: where it was sent, by whom, and all it said. */
export interface PassedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: HeaderList;
  readonly body: Uint8Array | undefined;
  /** The far end of the caller's own socket, where the mount that took it knew. */
  readonly remote: string | undefined;
}

export interface PassedResponse {
  readonly status: number;
  readonly headers: HeaderList;
  readonly body: Uint8Array;
}

/* oxlint-disable anti-slop/no-unknown-type-aliases -- an input and an answer cross between two processes as they are, and are given their types by the procedure they belong to */
/** One procedure call made by the app's own code: as the server, or as a user it names. */
export interface PassedCall {
  readonly path: string;
  readonly input: unknown;
  readonly as: AuthUser | undefined;
  /** Asked with `.can`: judged, and not made. */
  readonly rehearse: boolean;
}

/** A write as it crosses: what the caller's side builds its own handle to it from. */
export interface PassedWrite {
  readonly id: string;
  readonly data: unknown;
  readonly changes: readonly Change[];
  readonly partition: Readonly<Record<string, string>>;
  readonly atMs: number;
  /** The server's own device, whose answer `accepted` waits for. */
  readonly server: DeviceId;
}

/** How a call ended: a write, any other answer, or the failure its result names. */
export type PassedAnswer =
  | { readonly write: PassedWrite }
  | { readonly value: unknown }
  | { readonly error: Error };

/** Everything one process asks of another, by name: what is sent, and what comes back. */
export interface Questions {
  readonly request: {
    /** `by` is which of the server's own it is for: a mount's `handler`, or Bun's single-port `fetch`. */
    readonly sent: { readonly request: PassedRequest; readonly by: "handler" | "fetch" };
    readonly answer: PassedResponse;
  };
  /** Whether a socket may open onto a room: a refusal to send, or nothing. */
  readonly gate: {
    readonly sent: { readonly request: PassedRequest; readonly room: string };
    readonly answer: PassedResponse | undefined;
  };
  readonly call: {
    readonly sent: { readonly name: string; readonly input: unknown; readonly beside: CallOptions };
    readonly answer: CallOutcome;
  };
  readonly api: { readonly sent: PassedCall; readonly answer: PassedAnswer };
  readonly write: { readonly sent: string; readonly answer: OperationRow | undefined };
  readonly vouches: {
    readonly sent: { readonly peer: PeerId; readonly seq: SeqNum };
    readonly answer: readonly VouchRow[];
  };
  readonly access: { readonly sent: AccessChange; readonly answer: Error | undefined };
  readonly operate: {
    readonly sent: { readonly operation: Operation; readonly given: unknown };
    readonly answer: { readonly value: unknown } | { readonly error: Error };
  };
  readonly hold: { readonly sent: string; readonly answer: undefined };
  readonly status: { readonly sent: undefined; readonly answer: ServerStatus };
}
/* oxlint-enable anti-slop/no-unknown-type-aliases */
export type Question = keyof Questions;

/** What an access change is, and whose. `recheck` has a user's devices ask again who they are. */
export interface AccessChange {
  readonly change: "refresh" | "revoke" | "recheck";
  readonly user: string;
  readonly device: PeerId | undefined;
}

/** A question as it is sealed: its name, and what it sends. */
export type Asked = {
  readonly [Q in Question]: { readonly question: Q; readonly sent: Questions[Q]["sent"] };
}[Question];

/** A request as another process can answer it: everything the caller sent, and who they were. */
export const passRequest = async (request: Request, bodied = true): Promise<PassedRequest> => {
  const body = bodied ? new Uint8Array(await request.arrayBuffer()) : undefined;
  return {
    url: request.url,
    method: request.method,
    headers: [...request.headers],
    body: body?.byteLength === 0 ? undefined : body,
    remote: remoteAddress(request),
  };
};

/**
 * The caller's own request again, in the process that answers it: the address, the origin and
 * the cookies are theirs, and nothing of the process that passed it on is in it.
 */
export const receiveRequest = (passed: PassedRequest): Request => {
  const init = {
    method: passed.method,
    headers: passed.headers.map(([n, v]): [string, string] => [n, v]),
  };
  if (passed.body !== undefined) Object.assign(init, { body: passed.body });
  const request = new Request(passed.url, init);
  noteRemoteAddress(request, passed.remote);
  return request;
};

export const passResponse = async (response: Response): Promise<PassedResponse> => ({
  status: response.status,
  headers: [...response.headers],
  body: new Uint8Array(await response.arrayBuffer()),
});

export const receiveResponse = ({ status, headers, body }: PassedResponse): Response => {
  const sent = new Headers();
  for (const [name, value] of headers) sent.append(name, value);
  // SAFETY: the codec makes the bytes over a plain `ArrayBuffer`; the DOM's type only doubts it
  const bytes = body.byteLength === 0 ? null : (body as Uint8Array<ArrayBuffer>);
  return new Response(bytes, { status, headers: sent });
};
