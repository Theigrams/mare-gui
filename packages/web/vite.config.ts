import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const gatewayTarget = process.env.MARE_GATEWAY_URL || "http://127.0.0.1:3090";
const isFixtureDev = process.env.VITE_MARE_MODE === "fixtures";

function matchVendorChunk(id: string): string | undefined {
  if (!id.includes("node_modules")) return undefined;
  if (id.includes("@tiptap") || id.includes("prosemirror")) {
    return "vendor-editor";
  }
  if (
    id.includes("react-markdown") ||
    id.includes("remark-") ||
    id.includes("rehype-") ||
    id.includes("katex") ||
    id.includes("unified") ||
    id.includes("mdast-") ||
    id.includes("hast-") ||
    id.includes("micromark")
  ) {
    return "vendor-markdown";
  }
  if (id.includes("highlight.js")) {
    return "vendor-highlight";
  }
  if (id.includes("@xterm/")) {
    return "vendor-xterm";
  }
  if (id.includes("motion") || id.includes("framer-motion")) {
    return "vendor-motion";
  }
  return undefined;
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@mare-gui/contracts": path.resolve(
        import.meta.dirname,
        "../contracts/src/index.ts",
      ),
      "@mare-gui/protocol": path.resolve(
        import.meta.dirname,
        "../protocol/src/index.ts",
      ),
      "@mare-gui/changes": path.resolve(
        import.meta.dirname,
        "../changes/src/index.ts",
      ),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: false,
    proxy: isFixtureDev
      ? undefined
      : {
          "/rpc": {
            target: gatewayTarget,
            ws: true,
            changeOrigin: true,
          },
          "/api": {
            target: gatewayTarget,
            ws: true,
            changeOrigin: true,
          },
          "/readyz": {
            target: gatewayTarget,
            changeOrigin: true,
          },
        },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
    rollupOptions: {
      output: {
        manualChunks: matchVendorChunk,
      },
    },
  },
});
