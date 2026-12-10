import type { Plugin } from "vite";

const NOTO_SC_CSS_RE = /@fontsource-variable\/noto-sans-sc\/index\.css(?:$|\?)/;

const REDUNDANT_NON_CJK_BLOCK_RE =
  /\/\*\s*noto-sans-sc-(?:latin|latin-ext|cyrillic|vietnamese)-wght-normal\s*\*\/\s*@font-face\s*\{[^}]*\}\s*/g;

const METRIC_OVERRIDES = [
  "  size-adjust: 94%;",
  "  ascent-override: 107.4%;",
  "  descent-override: 31.9%;",
  "  line-gap-override: 0%;",
].join("\n");

export function transformNotoSansScCss(code: string): string {
  const cjkOnly = code.replace(REDUNDANT_NON_CJK_BLOCK_RE, "");
  return cjkOnly.replace(/(@font-face\s*\{[^}]*?)(\n?\})/g, (_, body: string, close: string) => {
    if (body.includes("size-adjust:")) return `${body}${close}`;
    return `${body.trimEnd()}\n${METRIC_OVERRIDES}${close}`;
  });
}

export function cjkFontMetricsPlugin(): Plugin {
  return {
    name: "vite-plugin-cjk-font-metrics",
    enforce: "pre",
    transform(code, id) {
      if (!NOTO_SC_CSS_RE.test(id.replace(/\\/g, "/"))) return null;
      return {
        code: transformNotoSansScCss(code),
        map: null,
      };
    },
  };
}
