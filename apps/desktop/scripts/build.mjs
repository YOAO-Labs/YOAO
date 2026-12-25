import { build } from "esbuild";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

mkdirSync(path.join(rootDir, "dist/main"), { recursive: true });
mkdirSync(path.join(rootDir, "dist/preload"), { recursive: true });

const shared = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  external: ["electron"],
  sourcemap: true,
};

await Promise.all([
  build({
    ...shared,
    entryPoints: [path.join(rootDir, "src/main/index.ts")],
    outfile: path.join(rootDir, "dist/main/index.cjs"),
  }),
  build({
    ...shared,
    entryPoints: [path.join(rootDir, "src/preload/index.ts")],
    outfile: path.join(rootDir, "dist/preload/index.cjs"),
  }),
]);
