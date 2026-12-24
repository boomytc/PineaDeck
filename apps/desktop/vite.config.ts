import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const port = Number(process.env.PINEA_DEV_PORT ?? 8895);
if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 1420) {
  throw new Error("无效的 PINEA_DEV_PORT");
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${port}`,
        changeOrigin: false,
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
  },
  test: {
    environment: "jsdom",
    include: ["tests/**/*.test.{ts,tsx}"],
    globals: false,
  },
});
