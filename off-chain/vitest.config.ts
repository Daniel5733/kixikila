import { defineConfig } from "vitest/config";

// One test file at a time: the devnet integration tests share the devnet faucet,
// which fails top-ups that overlap ("Topup failed").
export default defineConfig({
  test: { fileParallelism: false },
});
