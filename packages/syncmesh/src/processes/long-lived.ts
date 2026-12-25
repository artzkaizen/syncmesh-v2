import { environment } from "@syncmesh/procedures/internal";

import { StartRefused } from "./turn.js";

type Env = Readonly<Record<string, string | undefined>>;

/** Hosts that run code per request and freeze or stop it in between, by what they leave in the environment. */
const PER_REQUEST: readonly (readonly [host: string, runs: (env: Env) => boolean])[] = [
  // `vercel env pull` writes these into a developer's own `.env`, where VERCEL_ENV is "development"
  ["a Vercel function", (env) => env["VERCEL"] === "1" && env["VERCEL_ENV"] !== "development"],
  ["a Netlify function", (env) => env["NETLIFY"] === "true" && env["NETLIFY_DEV"] !== "true"],
  ["an AWS Lambda function", (env) => env["AWS_LAMBDA_FUNCTION_NAME"] !== undefined],
  ["an Azure function", (env) => env["FUNCTIONS_WORKER_RUNTIME"] !== undefined],
  ["a Google Cloud function", (env) => env["FUNCTION_TARGET"] !== undefined],
];

/**
 * Refuses a process that cannot stay up: the server that runs sync holds a lock, connections and
 * its place in the log for as long as it lives. Only hosts that say what they are can be told.
 *
 * @throws {StartRefused} Where the host runs a process per request.
 */
export const assertLongLived = (env: Env = environment()): void => {
  const host = PER_REQUEST.find(([, runs]) => runs(env))?.[0];
  if (host === undefined) return;
  throw new StartRefused({
    message: `this is ${host}, which is stopped between requests: a server holds its lock, its connections and its place in the log for as long as it runs. Run it as a process that stays up`,
  });
};
