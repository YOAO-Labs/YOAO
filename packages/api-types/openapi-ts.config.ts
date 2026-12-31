import { defineConfig } from "@hey-api/openapi-ts";
import { resolve } from "node:path";

export default defineConfig({
  input: process.env.OPENAPI_URL ?? resolve(__dirname, "../../apps/api/openapi.snapshot.json"),
  output: {
    path: "src/generated",
    format: "prettier",
  },
  plugins: ["@hey-api/types"],
});
