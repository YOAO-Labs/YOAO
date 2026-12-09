import type { Plugin } from "vite";

interface OutputChunkLike {
  type: "chunk";
  fileName: string;
  facadeModuleId?: string | null;
  moduleIds?: string[];
  imports?: string[];
  viteMetadata?: {
    importedCss?: Set<string>;
  };
}

function isOutputChunk(value: unknown): value is OutputChunkLike {
  return Boolean(
    value && typeof value === "object" && (value as { type?: string }).type === "chunk",
  );
}

function collectChunkGraph(
  bundle: Record<string, unknown>,
  entryFileNames: string[],
  excludeJs: Set<string>,
  excludeCss: Set<string>,
): { js: string[]; css: string[] } {
  const js: string[] = [];
  const css: string[] = [];
  const seenJs = new Set<string>(excludeJs);
  const seenCss = new Set<string>(excludeCss);
  const queue = [...entryFileNames];

  while (queue.length > 0) {
    const fileName = queue.shift()!;
    if (seenJs.has(fileName)) continue;
    const item = bundle[fileName];
    if (!isOutputChunk(item)) continue;
    seenJs.add(fileName);
    js.push(fileName);
    const importedCss = item.viteMetadata?.importedCss;
    if (importedCss) {
      for (const cssFile of importedCss) {
        if (!seenCss.has(cssFile)) {
          seenCss.add(cssFile);
          css.push(cssFile);
        }
      }
    }
    for (const dep of item.imports ?? []) {
      if (!seenJs.has(dep)) queue.push(dep);
    }
  }

  return { js, css };
}

function findChunkBySuffix(bundle: Record<string, unknown>, suffix: string): string | null {
  for (const [fileName, value] of Object.entries(bundle)) {
    if (!isOutputChunk(value)) continue;
    const facade = value.facadeModuleId?.replace(/\\/g, "/");
    if (facade?.endsWith(suffix)) return fileName;
  }
  for (const [fileName, value] of Object.entries(bundle)) {
    if (!isOutputChunk(value)) continue;
    if (value.moduleIds?.some((id) => id.replace(/\\/g, "/").endsWith(suffix))) return fileName;
  }
  return null;
}

export function workbenchPreloadPlugin(): Plugin {
  let basePath = "/";

  return {
    name: "vite-plugin-workbench-preload",
    apply: "build",
    enforce: "post",
    configResolved(resolved) {
      basePath = resolved.base.endsWith("/") ? resolved.base : `${resolved.base}/`;
    },
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        const bundle = ctx.bundle as Record<string, unknown> | undefined;
        if (!bundle) return html;

        const existingJs = new Set<string>();
        const existingCss = new Set<string>();
        const attrRegex = /(?:src|href)=["']([^"']+)["']/g;
        for (const match of html.matchAll(attrRegex)) {
          const href = match[1];
          const normalized = href.startsWith(basePath)
            ? href.slice(basePath.length)
            : href.replace(/^\//, "");
          if (normalized.endsWith(".js")) existingJs.add(normalized);
          else if (normalized.endsWith(".css")) existingCss.add(normalized);
        }

        const workbenchEntry = findChunkBySuffix(bundle, "/pages/Workbench/WorkbenchPage.tsx");
        if (!workbenchEntry) return html;

        const base = collectChunkGraph(bundle, [workbenchEntry], existingJs, existingCss);
        const baseJsSet = new Set([...existingJs, ...base.js]);
        const baseCssSet = new Set([...existingCss, ...base.css]);

        const stageEntries: Record<string, string[]> = {
          image: [
            findChunkBySuffix(bundle, "/pages/Workbench/stages/image/ImageWorkbench.tsx"),
          ].filter((v): v is string => Boolean(v)),
          video: [
            findChunkBySuffix(bundle, "/pages/Workbench/stages/video/VideoWorkbench.tsx"),
            findChunkBySuffix(bundle, "/pages/Workbench/stage/VideoKonvaStage.tsx"),
          ].filter((v): v is string => Boolean(v)),
          "3d": [
            findChunkBySuffix(bundle, "/pages/Workbench/stages/three-d/ThreeDWorkbench.tsx"),
          ].filter((v): v is string => Boolean(v)),
        };

        const toHref = (file: string) => `${basePath}${file}`;
        const stagePayload: Record<string, [string[], string[]]> = {};
        for (const [kind, entries] of Object.entries(stageEntries)) {
          if (entries.length === 0) continue;
          const graph = collectChunkGraph(bundle, entries, baseJsSet, baseCssSet);
          stagePayload[kind] = [graph.js.map(toHref), graph.css.map(toHref)];
        }

        const payload = JSON.stringify({
          b: base.js.map(toHref),
          bc: base.css.map(toHref),
          s: stagePayload,
        });

        const script = `<script>(function(){var m=location.pathname.match(/^\\/projects\\/([^/]+)\\/(?:annotate|review)(?:\\/|$)/);if(!m)return;var d=document,h=d.head,p=${payload},k="";try{k=sessionStorage.getItem("yoao:workbench-stage-kind:"+m[1])||""}catch(e){}function a(u,c){var l=d.createElement("link");if(c){l.rel="preload";l.as="style"}else{l.rel="modulepreload";l.crossOrigin=""}l.href=u;h.appendChild(l)}p.b.forEach(function(u){a(u,0)});p.bc.forEach(function(u){a(u,1)});var s=p.s[k];if(s){s[0].forEach(function(u){a(u,0)});s[1].forEach(function(u){a(u,1)})}})();</script>`;

        return html.replace("</head>", `    ${script}\n  </head>`);
      },
    },
  };
}
