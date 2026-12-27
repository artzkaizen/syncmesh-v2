import type { Logger } from "@syncmesh/engine";
import type { OwnerRow } from "@syncmesh/postgres";
import type { Result as ResultType } from "@syncmesh/result";

import { Result, TaggedError } from "@syncmesh/result";
import { Temporal } from "@syncmesh/temporal";

import type { Answering } from "./answers.js";
import type { Asked, Question, Questions } from "./messages.js";
import type { Questions as Heard } from "./sealed.js";
import type { Turn } from "./turn.js";

import { answer, answerAsked } from "./answers.js";
import { createQuestions, openAnswer, sealQuestion } from "./sealed.js";
import { NoOwner } from "./turn.js";

/** What follows the sync path in the address one process passes its questions to another at. */
const PASSED = "/process";

/** The sync path without a trailing slash, and an address under it. */
export const under = (path: string, rest: string): string => `${path.replace(/\/+$/, "")}${rest}`;
export const passedPath = (path: string): string => under(path, PASSED);

/** The status of a question this process may not answer: it does not run sync, or was not asked by one of its own. */
const NOT_OURS = 421;
/** Statuses that say nothing of this server's was reached at the address: nothing was run. */
const NOT_REACHED = new Set([404, 405, NOT_OURS]);

/** How long to wait before asking again where nobody answered: a process is starting, or stopping. */
const AGAIN = Temporal.Duration.from({ milliseconds: 100 });

/**
 * The process that runs sync stopped while it was answering, or its answer was lost: whether the
 * call ran is not known.
 */
export class Unanswered extends TaggedError("Unanswered")<{ message: string }> {}

const UNANSWERED =
  "the process that runs sync went away while it was answering, so whether this ran is not known: look before asking again, or ask again under the same request id";

/** How one question sent to another process came back. */
type Came<T> =
  | { readonly came: "answered"; readonly answer: T }
  | { readonly came: "threw"; readonly error: Error }
  /** Nobody ran it: asking again cannot run it twice. */
  | { readonly came: "unheard"; readonly why: string }
  | { readonly came: "unsure"; readonly why: string };

type Reply<T> = { readonly answer: T } | { readonly threw: Error };

const asError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error(String(cause));

const REFUSED = new Set(["ConnectionRefused", "FailedToOpenSocket", "ECONNREFUSED", "ENOTFOUND"]);
/** Whether a request failed before anything was sent: the runtimes say so in a code. */
const neverSent = (error: Error): boolean => {
  const codes = [error, error.cause].map((each) =>
    each instanceof Error && "code" in each ? String(each.code) : "",
  );
  return codes.some((code) => REFUSED.has(code));
};

/** Sends one question to the process that runs sync, and opens its answer. */
async function post<Q extends Question>(
  owner: OwnerRow,
  path: string,
  asked: { readonly question: Q; readonly sent: Questions[Q]["sent"] },
  signal: AbortSignal,
): Promise<Came<Questions[Q]["answer"]>> {
  const { nonce, bytes } = sealQuestion(owner.key, asked);
  const came = await Result.tryPromise({
    try: async () => {
      const response = await fetch(under(owner.address ?? "", passedPath(path)), {
        method: "POST",
        // SAFETY: `sealPayload` allocates its bytes over a plain `ArrayBuffer`
        body: bytes as Uint8Array<ArrayBuffer>,
        redirect: "manual",
        // a kept connection the owner closed meanwhile would lose a question that was sent on it
        keepalive: false,
        signal,
      });
      return { status: response.status, body: new Uint8Array(await response.arrayBuffer()) };
    },
    catch: asError,
  });
  if (came.isErr()) {
    const why = `${came.error.name}: ${came.error.message}`;
    return { came: neverSent(came.error) ? "unheard" : "unsure", why };
  }
  const { status, body } = came.value;
  if (NOT_REACHED.has(status)) return { came: "unheard", why: `it answered ${String(status)}` };
  if (status !== 200) return { came: "unsure", why: `it answered ${String(status)}` };
  const opened = openAnswer(owner.key, nonce, body);
  if (opened.isErr()) return { came: "unsure", why: "its answer was not sealed by that process" };
  // SAFETY: opened under the run's own key, so it is what that process answered this question with
  const reply = opened.value as Reply<Questions[Q]["answer"]>;
  return "threw" in reply
    ? { came: "threw", error: reply.threw }
    : { came: "answered", answer: reply.answer };
}

export interface AskingDeps {
  readonly turn: Turn<Answering>;
  /** The sync path. */
  readonly path: string;
  readonly log: Logger;
}

export interface AskHow {
  /** Asking twice does no harm, so an answer that was lost is asked for again. */
  readonly safe: boolean;
}

/**
 * Asks whichever process runs sync: this one, by a plain call, or another, over the internal
 * network. While a hand-over is under way the question waits for the next owner. One that may
 * have been run by an owner that then went away is asked again only when it is `safe`.
 */
export function createAsker({ turn, path, log }: AskingDeps) {
  let unreached: string | undefined;
  /** Says once that the owner cannot be reached at its address, and once that it can again. */
  const reach = (owner: OwnerRow, why?: string): void => {
    if (why !== undefined && unreached !== owner.run) {
      unreached = owner.run;
      log.warn(
        "server.passed",
        `the process that runs sync is at ${owner.address ?? ""} and could not be reached there: ${why}`,
      );
    }
    if (why === undefined) unreached = undefined;
  };
  const pass = async <Q extends Question>(
    owner: OwnerRow,
    question: Q,
    sent: Questions[Q]["sent"],
  ) => {
    const gone = new AbortController();
    // an owner that is paused keeps its connections open and never answers: a new one is the sign
    const off = turn.onMove(() => gone.abort());
    const came = await post(owner, path, { question, sent }, gone.signal);
    off();
    return came;
  };
  return async function ask<Q extends Question>(
    question: Q,
    sent: Questions[Q]["sent"],
    { safe }: AskHow,
  ): Promise<Questions[Q]["answer"]> {
    let deadline: number | undefined;
    for (;;) {
      const place = await turn.find(deadline);
      deadline ??= performance.now() + turn.patience;
      if (place.built !== undefined) return answer(place.built, question, sent);
      const came = await pass(place.run, question, sent);
      if (came.came === "answered") {
        reach(place.run);
        return came.answer;
      }
      if (came.came === "threw") throw came.error;
      if (turn.now()?.run.run === place.run.run) reach(place.run, came.why);
      if (came.came === "unsure" && !safe) throw new Unanswered({ message: UNANSWERED });
      if (performance.now() > deadline)
        throw came.came === "unsure"
          ? new Unanswered({ message: UNANSWERED })
          : new NoOwner({
              message: `the process that runs sync could not be reached: ${came.why}`,
            });
      await new Promise((resolve) => setTimeout(resolve, AGAIN.total("milliseconds")));
    }
  };
}
export type Ask = ReturnType<typeof createAsker>;

const notOurs = (): Response => new Response(null, { status: NOT_OURS });

/**
 * Answers what the other processes ask of this one. Nothing is answered unless this process
 * runs sync and the question was sealed under its run's own key; anybody else is told only that
 * it is not for them.
 */
export function createReceiver(turn: Turn<Answering>, log: Logger) {
  const runs = new WeakMap<OwnerRow, Heard>();
  /** The questions of the run this process has now, and the server that answers them. */
  const mine = () => {
    const place = turn.now();
    if (place?.built === undefined) return undefined;
    const heard = runs.get(place.run) ?? createQuestions(place.run.key);
    runs.set(place.run, heard);
    return { server: place.built, heard };
  };
  const open = (sealed: Uint8Array) => {
    const own = mine();
    if (own === undefined) return undefined;
    const opened = own.heard.open(sealed);
    if (opened.isErr()) {
      if (opened.error !== "unsealed")
        log.warn(
          "server.passed",
          opened.error === "stale"
            ? "a message of another process was refused: its clock and this one's are more than two minutes apart"
            : "a message of another process was refused: it was sent before",
        );
      return undefined;
    }
    return { ...own, ...opened.value };
  };
  return {
    /** Answers a request made to {@link passedPath}. */
    answer: async (request: Request): Promise<Response> => {
      const own = open(new Uint8Array(await request.arrayBuffer()));
      if (own === undefined) return notOurs();
      const { server, heard, nonce } = own;
      const ended: ResultType<unknown, Error> = await Result.tryPromise({
        // SAFETY: sealed by a process of this same server, which sends nothing else
        try: () => answerAsked(server, own.said as Asked),
        catch: asError,
      });
      const reply = ended.isOk() ? { answer: ended.value } : { threw: ended.error };
      // SAFETY: `sealPayload` allocates its bytes over a plain `ArrayBuffer`
      return new Response(heard.answer(nonce, reply) as Uint8Array<ArrayBuffer>);
    },
    /** What a process said beside a socket it opens, when it is one of this server's. */
    open: (sealed: Uint8Array) => open(sealed)?.said,
  };
}
export type Receiver = ReturnType<typeof createReceiver>;
