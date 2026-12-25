import react from "@vitejs/plugin-react";
import { syncmesh } from "syncmesh/vite";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [react(), syncmesh()],
  // how this workspace builds, checks and tests the app; nothing here is for syncmesh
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
        env: ["NOTES_TEST_PG_URL"],
      },
    },
  },
});
