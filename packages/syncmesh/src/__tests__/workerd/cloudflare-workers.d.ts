/**
 * The two exports of workerd's `cloudflare:workers` the object uses, declared here rather than
 * taken from `@cloudflare/workers-types`, whose globals would replace this package's own.
 */
declare module "cloudflare:workers" {
  /** An object's storage, which `drizzle(ctx.storage)` is made over. */
  export interface DurableStorage {
    readonly sql: { exec(statement: string): object };
  }

  export interface DurableObjectState {
    readonly storage: DurableStorage;
  }

  export abstract class DurableObject<Env = object> {
    protected readonly ctx: DurableObjectState;
    protected readonly env: Env;
    constructor(ctx: DurableObjectState, env: Env);
    fetch(request: Request): Promise<Response>;
  }
}
