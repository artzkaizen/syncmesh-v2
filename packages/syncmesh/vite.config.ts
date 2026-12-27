import { library } from "@syncmesh/config/vite";

// one entry per role (plan/api-redesign.md 5.1); an entry with nothing behind it yet is not here
export default library({
  testEnv: ["SYNCMESH_PG_URL"],
  entries: [
    "src/index.native.ts",
    "src/server.ts",
    "src/cli.ts",
    "src/react.ts",
    "src/elysia.ts",
    "src/bun.ts",
    "src/hono.ts",
    "src/next.ts",
    "src/node.ts",
    "src/cloudflare.ts",
    "src/relay.ts",
    "src/transports.ts",
    "src/expo.ts",
    "src/better-auth.ts",
    "src/testing.ts",
    "src/loro.ts",
    "src/otel.ts",
    "src/devtools.ts",
    "src/devtools.native.ts",
    "src/vite.ts",
    "src/worker.ts",
    "src/advanced.ts",
  ],
});
