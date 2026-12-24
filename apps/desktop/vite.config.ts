import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const portFile = fileURLToPath(new URL("../../target/pinea-vite-port", import.meta.url));

function devPort(): number {
  try {
    const port = Number(readFileSync(portFile, "utf8"));
    if (Number.isInteger(port) && port > 0 && port <= 65535 && port !== 1420) return port;
    throw new Error("无效的桌面开发代理端口");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 8895;
    throw err;
  }
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 1420,
    strictPort: true,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8895",
        changeOrigin: false,
        ws: true,
        // 同源转发 HTTP 和 WebSocket。仅从壳写入的本地文件读取端口，保留 Host 和 Origin。
        configure(_proxy, options) {
          options.bypass = () => {
            options.target = `http://127.0.0.1:${devPort()}`;
          };
        },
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
