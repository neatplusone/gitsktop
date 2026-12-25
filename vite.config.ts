import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  // The highlighter worker imports each grammar on demand. Vite's default iife
  // worker format can't code-split, so it would fail the build.
  worker: {
    format: "es",
  },

  // Tests default to the plain node environment, which is what the pure
  // modules in `src/utils` want and what keeps the suite fast. The handful of
  // files that render components opt in per-file with a
  // `// @vitest-environment jsdom` docblock, rather than every test paying
  // for a DOM it never touches.
  test: {
    environment: "node",
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
