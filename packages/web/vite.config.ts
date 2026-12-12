import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

/** Where `npm run dev:web` sends API calls; the server's default port. */
const apiTarget = process.env.AGENTTRACE_DEV_API_URL ?? "http://localhost:4000";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    // The page and the API share an origin in development, as they do when
    // the server serves the built UI, so no CORS setup is needed.
    proxy: {
      "/v1": { target: apiTarget, changeOrigin: true },
      "/health": { target: apiTarget, changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    // Every asset is a file: the server's Content-Security-Policy allows
    // only same-origin resources, so no data: URIs.
    assetsInlineLimit: 0,
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["e2e/**", "node_modules/**", "dist/**"],
    env: { TZ: "UTC" },
    // jsdom renders are slow on some machines when files run in parallel.
    testTimeout: 15_000,
    restoreMocks: true,
  },
});
