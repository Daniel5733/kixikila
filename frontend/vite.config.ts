import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The app imports the protocol bindings straight from ../off-chain/src, so the
// browser and the tests run the same transaction builders. `dedupe` makes those
// files use this package's copy of MeshJS.
//
// Koios answers the CORS preflight but not the request with
// Access-Control-Allow-Origin, so the app calls it through a same-origin proxy,
// /koios/<network>/<endpoint>: this one in dev and preview, a Pages Function
// (functions/koios) when deployed.
const koios = Object.fromEntries(
  (["preprod", "preview", "mainnet"] as const).map((network) => [
    `/koios/${network}`,
    {
      target: network === "mainnet" ? "https://api.koios.rest" : `https://${network}.koios.rest`,
      changeOrigin: true,
      rewrite: (path: string) => path.replace(`/koios/${network}`, "/api/v1"),
      // Mesh sends "Bearer undefined" without a token; Koios refuses it.
      configure: (proxy: { on: (event: "proxyReq", fn: (req: { removeHeader(name: string): void }) => void) => void }) =>
        proxy.on("proxyReq", (req) => req.removeHeader("authorization")),
    },
  ]),
);

export default defineConfig({
  server: { proxy: koios },
  preview: { proxy: koios },
  plugins: [nodePolyfills({ include: ["buffer", "crypto", "stream", "util"] })],
  resolve: {
    alias: {
      "@kixikila": fileURLToPath(new URL("../off-chain/src", import.meta.url)),
    },
    dedupe: ["@meshsdk/core"],
  },
  build: { target: "es2022" },
});
