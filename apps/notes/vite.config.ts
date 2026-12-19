import viteReact from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

const SERVER = "http://localhost:4320";

export default defineConfig({
  plugins: [viteReact()],
  // `@sqlite.org/sqlite-wasm` fetches its `.wasm` beside itself: pre-bundling moves it away.
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
  resolve: { conditions: ["@syncmesh/source", "module", "browser", "development|production"] },
  worker: { format: "es" },
  // In development the page comes from Vite and everything else from the one server, under the
  // page's own origin, so the session cookie reaches the API and the sync socket alike.
  server: {
    proxy: {
      "/api": { target: SERVER },
      "/sync": { target: SERVER, ws: true },
    },
  },
  run: {
    tasks: {
      build: {
        command: "vp build",
        dependsOn: [{ task: "build", from: "dependencies" }],
        output: ["dist/**"],
      },
      typecheck: {
        command: "tsc -p tsconfig.json",
        dependsOn: [{ task: "build", from: "dependencies" }],
      },
      test: {
        command: "bun test",
        dependsOn: [{ task: "build", from: "dependencies" }],
        env: ["NOTES_TEST_PG_URL"],
      },
    },
  },
});
