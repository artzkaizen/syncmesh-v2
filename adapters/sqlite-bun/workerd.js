// what a Worker's bundler finds here, so it is not asked for a runtime a Worker does not have
throw new Error(
  "bun:sqlite is not reached from a Durable Object: give createServer the object's own storage, as in drizzle(ctx.storage)",
);
