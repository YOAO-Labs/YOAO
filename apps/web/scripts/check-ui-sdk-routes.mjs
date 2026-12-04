import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const routes = {
  login: ["index.html"],
  workbench: ["index.html", "WorkbenchPage"],
  "workbench-3d": ["index.html", "WorkbenchPage", "ThreeDWorkbench"],
  dashboard: ["index.html", "AppShell", "DashboardPage"],
  "project-templates": ["index.html", "AppShell", "ProjectTemplatesPage"],
  "project-settings": ["index.html", "AppShell", "ProjectSettingsPage"],
  "model-market": ["index.html", "AppShell", "ModelMarketPage"],
};

function readBuild(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, ".vite/manifest.json"), "utf8"));
  const measured = new Map();

  function entry(name) {
    if (manifest[name]) return name;
    const keys = Object.keys(manifest).filter((key) => manifest[key].name === name);
    if (keys.length !== 1) throw new Error(`Expected one ${name} entry in ${directory}: ${keys}`);
    return keys[0];
  }

  function measure(key) {
    if (measured.has(key)) return measured.get(key);
    const chunk = manifest[key];
    const path = join(directory, chunk.file);
    const { sources } = JSON.parse(readFileSync(`${path}.map`, "utf8"));
    if (!Array.isArray(sources)) throw new Error(`Missing source list: ${path}.map`);
    const sdkModules = sources.flatMap((source) => {
      const [, module] = source.split("/node_modules/@ui-sdk/");
      return module ? [module] : [];
    });
    const result = {
      file: chunk.file,
      gzip: gzipSync(readFileSync(path), { level: 6 }).length,
      sdkModules,
    };
    measured.set(key, result);
    return result;
  }

  return Object.fromEntries(
    Object.entries(routes).map(([route, names]) => {
      const keys = new Set(names.map(entry));
      for (const key of keys) {
        for (const child of manifest[key].imports ?? []) keys.add(child);
      }
      const chunks = [...keys].map(measure);
      return [
        route,
        {
          gzip: chunks.reduce((sum, chunk) => sum + chunk.gzip, 0),
          sdkChunks: chunks.filter((chunk) => chunk.sdkModules.length > 0),
        },
      ];
    }),
  );
}

const [directory = "dist", baselineDirectory] = process.argv.slice(2);
const current = readBuild(directory);
const baseline = baselineDirectory && readBuild(baselineDirectory);
for (const [route, { gzip, sdkChunks }] of Object.entries(current)) {
  const protectedRoute = route === "login" || route.startsWith("workbench");
  const unexpectedModules = protectedRoute
    ? [...new Set(sdkChunks.flatMap((chunk) => chunk.sdkModules))].filter(
        (module) =>
          route === "login" ||
          !/^(?:core\/dist\/(?:foundation\/|components\/(?:radio|segmented-control)\/)|react\/dist\/(?:radio|segmented-control|render-element|use-primitive|field-context)\.js$)/.test(
            module,
          ),
      )
    : [];
  const delta = baseline && gzip - baseline[route].gzip;
  console.log(
    JSON.stringify({
      route,
      gzip,
      delta,
      unexpectedModules,
      sdkChunks: sdkChunks.map(({ file, gzip, sdkModules }) => ({
        file,
        gzip,
        sdkSources: sdkModules.length,
      })),
    }),
  );
  if (unexpectedModules.length || delta > 26_932) {
    process.exitCode = 1;
  }
}
