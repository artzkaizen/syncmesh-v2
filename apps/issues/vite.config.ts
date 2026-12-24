import { tanstackRouter } from "@tanstack/router-plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { syncmesh } from "syncmesh/vite";
import { defineConfig } from "vite-plus";

export default defineConfig({
  /**
   * **The route tree is generated, not written, and this plugin is the only thing that writes it.**
   *
   * `src/routes/**` is the declaration — a file per URL, a `route.tsx` per layout — and
   * `src/routeTree.gen.ts` is the tree those files add up to, regenerated on every dev start and
   * on every file added or renamed underneath the directory. Nothing imports a route from another
   * route, so a path that moves is a file that moves, and the types for `to`, `params` and
   * `search` follow it without a single hand-edited union.
   *
   * The generated file carries `@ts-nocheck` and is ignored by the repo's lint and format gates
   * (the `routeTree.gen.ts` entry in the root `vite.config.ts`), which is why it sits at that
   * exact path rather than beside the components it wires together.
   *
   * Code splitting is deliberately off. This app's whole point is that it works with the network
   * gone, and a route that fetches its own component on first navigation is a screen that a lost
   * connection can withhold — the one failure mode the rest of the architecture spends its effort
   * making impossible.
   */
  plugins: [
    tanstackRouter({
      target: "react",
      routesDirectory: "src/routes",
      generatedRouteTree: "src/routeTree.gen.ts",
      autoCodeSplitting: false,
      quoteStyle: "double",
      semicolons: true,
    }),

    /**
     * Fast Refresh. A `.tsx` module here exports components and nothing else, because one that also
     * exports a hook is reloaded whole; the hooks live in `.ts` files beside them.
     */
    viteReact(),
    syncmesh({ server: "http://localhost:4340" }),
  ],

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
        command: "bun test --timeout 30000",
        dependsOn: [{ task: "build", from: "dependencies" }],
      },
    },
  },
});
