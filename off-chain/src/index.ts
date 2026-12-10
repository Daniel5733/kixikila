// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { Kixikila, ProtocolSettings } from "kixikila-off-chain";
//
// Node-only helpers (building a wallet from environment variables, persisting
// the Settings deployment) live in ./node.ts so they never reach a browser
// bundle.
export * from "./contract.js";
export * from "./kixikila.js";
export * from "./settings.js";
