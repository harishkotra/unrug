import { defineConfig, loadEnv, type ProxyOptions } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), ["BLOCKFROST_", "DEMETER_"]);
  const project = env.BLOCKFROST_PROJECT_ID;
  const authenticatedEndpoint = env.DEMETER_BLOCKFROST_URL?.trim();
  let demeter: URL | undefined;
  if (authenticatedEndpoint) {
    try {
      demeter = new URL(authenticatedEndpoint);
    } catch {
      throw new Error("DEMETER_BLOCKFROST_URL must be a valid HTTPS URL.");
    }
    const isPreprodHost = /^(?:[a-z0-9-]+\.)*cardano-preprod\.blockfrost-m1\.(?:dmtr\.host|demeter\.run)$/.test(demeter.hostname);
    if (demeter.protocol !== "https:" || !isPreprodHost || demeter.port || demeter.username ||
        demeter.password || demeter.search || demeter.hash) {
      throw new Error("DEMETER_BLOCKFROST_URL must be the Demeter Cardano Preprod Blockfrost endpoint.");
    }
  }
  const basePath = demeter?.pathname.replace(/\/+$/, "") ?? "";
  const apiPath = basePath.endsWith("/api/v0") ? basePath : `${basePath}/api/v0`;
  const proxy: Record<string, ProxyOptions> = {
    "/api/preprod/": {
      target: demeter?.origin ?? "https://cardano-preprod.blockfrost.io",
      changeOrigin: true,
      rewrite: (path: string) => path.replace(/^\/api\/preprod\//, () => `${apiPath}/`),
      configure(server) {
        server.on("proxyReq", (request) => {
          request.removeHeader("project_id");
          if (!demeter && project?.startsWith("preprod")) {
            request.setHeader("project_id", project);
          }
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
