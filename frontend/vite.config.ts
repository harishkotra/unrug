import { defineConfig, loadEnv, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig(({ mode }) => {
  const project = loadEnv(mode, process.cwd(), "BLOCKFROST_").BLOCKFROST_PROJECT_ID;
  const proxy: Record<string, ProxyOptions> = {
    "/api/preprod/": {
      target: "https://cardano-preprod.blockfrost.io",
      changeOrigin: true,
      rewrite: (path: string) => path.replace(/^\/api\/preprod\//, "/api/v0/"),
      configure(server) {
        server.on("proxyReq", (request) => {
          request.setHeader("project_id", project?.startsWith("preprod") ? project : "");
        });
      },
    },
  };
  return {
    plugins: [react(), nodePolyfills({
      include: ["buffer", "crypto", "events", "process", "stream", "util"],
      protocolImports: true,
    })],
    resolve: { dedupe: ["@meshsdk/core"] },
    server: { host: "127.0.0.1", proxy },
    preview: { host: "127.0.0.1", proxy },
    build: { target: "esnext" },
  };
});
