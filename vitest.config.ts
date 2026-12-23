import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@mare-gui/contracts": path.resolve(__dirname, "packages/contracts/src/index.ts"),
      "@mare-gui/protocol": path.resolve(__dirname, "packages/protocol/src/index.ts"),
      "@mare-gui/changes": path.resolve(__dirname, "packages/changes/src/index.ts"),
      "@mare-gui/host": path.resolve(__dirname, "packages/host/src/index.ts"),
    },
  },
  test: {
    include: [
      "packages/**/*.test.{ts,tsx}",
      "apps/**/*.test.{ts,tsx}",
      "tests/**/*.test.{ts,tsx}",
    ],
    passWithNoTests: true,
  },
});
