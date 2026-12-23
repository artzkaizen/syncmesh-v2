/**
 * An app's Durable Object, as section 5.10 of plan/api-redesign.md writes it. Bundled by
 * `cloudflare.test.ts` and loaded into workerd; never imported by a test.
 */
import type { DurableObjectState } from "cloudflare:workers";

import { DurableObject } from "cloudflare:workers";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { syncmesh } from "syncmesh/cloudflare";
import { createServer } from "syncmesh/server";

import { organization, procedures, schema } from "../fixtures.js";

interface Env {
  readonly SECRET: string;
  readonly SYNC: {
    readonly getByName: (name: string) => { fetch(asked: Request): Promise<Response> };
  };
}

const CREATE =
  "CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, body TEXT NOT NULL, authorId TEXT NOT NULL)";

export class Sync extends DurableObject<Env> {
  readonly #answer;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(CREATE);
    this.#answer = syncmesh(
      createServer({
        schema,
        procedures,
        database: drizzle(ctx.storage),
        secret: env.SECRET,
        auth: {
          // who a request is from is the test's to say: its token is the person's id
          user: (request) => {
            const id = request.headers.get("authorization")?.replace("Bearer ", "");
            return Promise.resolve(id === undefined ? null : { id, name: id });
          },
          memberships: () => Promise.resolve([organization.membership("acme", "member")]),
        },
      }),
    );
  }

  override fetch(request: Request): Promise<Response> {
    return this.#answer(request);
  }
}

export default {
  fetch: (request: Request, env: Env) => env.SYNC.getByName("main").fetch(request),
};
