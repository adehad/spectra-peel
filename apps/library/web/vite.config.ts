import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const server = process.env["LIBRARY_SERVER"] ?? "http://127.0.0.1:5180";

/**
 * The server answers only a Host and Origin naming itself, so the proxy sends its own Host and drops the
 * page's Origin. A cross-site page still cannot write through it: the server wants JSON, which needs a
 * preflight that no route answers.
 */
const target: ProxyOptions = {
  target: server,
  changeOrigin: true,
  configure: (proxy) => proxy.on("proxyReq", (req) => req.removeHeader("origin")),
};

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: { outDir: "../dist", emptyOutDir: true, target: "es2023" },
  server: { host: "0.0.0.0", proxy: { "/api": target, "/audio": target, "/cover": target } },
});
