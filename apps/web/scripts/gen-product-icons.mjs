#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, "../public");

function parseAccentArg() {
  const idx = process.argv.indexOf("--accent");
  if (idx === -1) return "monochrome";
  const value = process.argv[idx + 1];
  if (value !== "monochrome" && value !== "cobalt") {
    throw new Error(`Unsupported --accent value "${value}". Expected "monochrome" or "cobalt".`);
  }
  return value;
}

function buildNaturalSproutPath({
  cx = 500,
  scaleX = 0.945,
  leftTipDrop = 11,
  rightLift = 11,
} = {}) {
  const L = (dx, y) =>
    `${(cx - dx * scaleX).toFixed(1)} ${(y + leftTipDrop * (dx / 248)).toFixed(1)}`;
  const R = (dx, y) =>
    `${(cx + dx * scaleX).toFixed(1)} ${(y - rightLift * (dx / 248)).toFixed(1)}`;

  const outer = [
    `M${cx - 25} 740`,
    `C${cx - 25} 668 ${cx - 22} 592 ${cx - 21} 522`,
    `C${cx - 20} 486 ${cx - 34} 460 ${cx - 56} 440`,
    `C${L(116, 418)} ${L(180, 332)} ${L(246, 356)}`,
    `C${L(251, 358)} ${L(253, 351)} ${L(249, 344)}`,
    `C${L(220, 282)} ${L(152, 248)} ${L(90, 274)}`,
    `C${L(38, 296)} ${L(14, 366)} ${cx} 454`,
    `C${R(14, 366)} ${R(38, 296)} ${R(90, 274)}`,
    `C${R(152, 248)} ${R(220, 282)} ${R(249, 344)}`,
    `C${R(253, 351)} ${R(251, 358)} ${R(246, 356)}`,
    `C${R(180, 332)} ${R(116, 418)} ${cx + 56} 440`,
    `C${cx + 34} 460 ${cx + 20} 486 ${cx + 21} 522`,
    `C${cx + 22} 592 ${cx + 25} 668 ${cx + 25} 740`,
    `C${cx + 25} 748 ${cx + 19} 753 ${cx + 12} 753`,
    `H${cx - 12}`,
    `C${cx - 19} 753 ${cx - 25} 748 ${cx - 25} 740 Z`,
  ].join(" ");

  const leftVein = `M${L(44, 408)} C${L(80, 348)} ${L(132, 310)} ${L(198, 328)} C${L(136, 326)} ${L(88, 362)} ${L(56, 416)} C${L(50, 422)} ${L(40, 416)} ${L(44, 408)} Z`;
  const rightVein = `M${R(44, 408)} C${R(80, 348)} ${R(132, 310)} ${R(198, 328)} C${R(136, 326)} ${R(88, 362)} ${R(56, 416)} C${R(50, 422)} ${R(40, 416)} ${R(44, 408)} Z`;

  return `${outer} ${leftVein} ${rightVein}`;
}

export function buildProductIconSvg({ accent = "monochrome", fullBleed = false } = {}) {
  const isCobalt = accent === "cobalt";
  const rx = fullBleed ? 0 : 224;
  const swFrame = 34;
  const swHandle = 44;
  const boxMin = 192;
  const boxMax = 832;
  const cornerR = 32;
  const handleR = 58;

  const stopDist = handleR + 16;
  const tlPath = `M${boxMin} ${boxMax - stopDist}V${boxMin + cornerR}Q${boxMin} ${boxMin} ${boxMin + cornerR} ${boxMin}H${boxMax - stopDist}`;
  const brPath = `M${boxMax} ${boxMin + stopDist}V${boxMax - cornerR}Q${boxMax} ${boxMax} ${boxMax - cornerR} ${boxMax}H${boxMin + stopDist}`;

  const sproutPath = buildNaturalSproutPath({
    cx: 500,
    scaleX: 0.945,
    leftTipDrop: 11,
    rightLift: 11,
  });

  const cursorPath =
    "M570 550 L594 738 C596 750 611 754 620 743 L654 696 C662 686 674 680 687 679 L742 675 C755 674 760 658 750 649 L592 535 C582 527 568 537 570 550 Z";

  const handleStroke = isCobalt ? "url(#yoao-accent)" : "#FFFFFF";
  const cursorFill = isCobalt ? "url(#yoao-accent)" : "#FFFFFF";

  const rimDef = fullBleed
    ? ""
    : `
    <linearGradient id="yoao-rim" x1="512" y1="0" x2="512" y2="1024" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="rgba(255,255,255,0.22)"/>
      <stop offset="45%" stop-color="rgba(255,255,255,0.07)"/>
      <stop offset="100%" stop-color="rgba(255,255,255,0.13)"/>
    </linearGradient>`;

  const accentDef = isCobalt
    ? `
    <linearGradient id="yoao-accent" x1="192" y1="192" x2="832" y2="832" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#60A5FA"/>
      <stop offset="100%" stop-color="#3B82F6"/>
    </linearGradient>`
    : "";

  const rimRect = fullBleed
    ? ""
    : `\n  <rect x="6" y="6" width="1012" height="1012" rx="${rx - 6}" fill="none" stroke="url(#yoao-rim)" stroke-width="12"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" role="img" aria-label="YOAO">
  <defs>
    <linearGradient id="yoao-bg" x1="180" y1="36" x2="844" y2="988" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#1b1e26"/>
      <stop offset="100%" stop-color="#0c0e12"/>
    </linearGradient>${rimDef}${accentDef}
  </defs>
  <rect width="1024" height="1024"${rx ? ` rx="${rx}"` : ""} fill="url(#yoao-bg)"/>${rimRect}
  <g fill="none" stroke="#FFFFFF" stroke-opacity="0.54" stroke-width="${swFrame}" stroke-linecap="butt" stroke-linejoin="round">
    <path d="${tlPath}"/>
    <path d="${brPath}"/>
  </g>
  <g fill="none" stroke="${handleStroke}" stroke-width="${swHandle}">
    <circle cx="${boxMax}" cy="${boxMin}" r="${handleR}"/>
    <circle cx="${boxMin}" cy="${boxMax}" r="${handleR}"/>
  </g>
  <path d="${sproutPath}" fill="#FFFFFF" fill-rule="evenodd"/>
  <path d="${cursorPath}" fill="${cursorFill}"/>
</svg>
`;
}

function findChromeBinary() {
  for (const candidate of ["google-chrome", "chromium", "chromium-browser"]) {
    try {
      const resolved = execFileSync("which", [candidate], { encoding: "utf8" }).trim();
      if (resolved) return resolved;
    } catch {
      continue;
    }
  }
  throw new Error("Chrome or Chromium binary is required to rasterize SVG icons.");
}

function renderSvgToPng(chromeBin, tmpDir, svg, size, outPath) {
  const dataUri = `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
  const htmlPath = path.join(tmpDir, `render-${size}.html`);
  writeFileSync(
    htmlPath,
    `<!doctype html><html><body style="margin:0;padding:0;background:transparent;width:${size}px;height:${size}px;overflow:hidden;"><img src="${dataUri}" width="${size}" height="${size}" style="display:block;"/></body></html>`,
  );
  execFileSync(
    chromeBin,
    [
      "--headless=new",
      "--disable-gpu",
      "--default-background-color=00000000",
      "--force-device-scale-factor=1",
      `--window-size=${size},${size}`,
      `--screenshot=${outPath}`,
      `file://${htmlPath}`,
    ],
    { stdio: "pipe" },
  );
}

function packPngsToIco(entries) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(entries.length, 4);

  const dirBuffers = [];
  let offset = 6 + entries.length * 16;

  for (const { size, data } of entries) {
    const dir = Buffer.alloc(16);
    dir.writeUInt8(size >= 256 ? 0 : size, 0);
    dir.writeUInt8(size >= 256 ? 0 : size, 1);
    dir.writeUInt8(0, 2);
    dir.writeUInt8(0, 3);
    dir.writeUInt16LE(1, 4);
    dir.writeUInt16LE(32, 6);
    dir.writeUInt32LE(data.length, 8);
    dir.writeUInt32LE(offset, 12);
    dirBuffers.push(dir);
    offset += data.length;
  }

  return Buffer.concat([header, ...dirBuffers, ...entries.map((e) => e.data)]);
}

function main() {
  const accent = parseAccentArg();
  const chromeBin = findChromeBinary();
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "yoao-icon-gen-"));

  try {
    const canonicalSvg = buildProductIconSvg({ accent, fullBleed: false });
    const fullBleedSvg = buildProductIconSvg({ accent, fullBleed: true });

    const svgPath = path.join(PUBLIC_DIR, "ai-annotation-platform-icon.svg");
    writeFileSync(svgPath, canonicalSvg, "utf8");

    const targets = [
      { file: "favicon-16x16.png", size: 16, svg: canonicalSvg },
      { file: "favicon-32x32.png", size: 32, svg: canonicalSvg },
      { file: "favicon-48x48.png", size: 48, svg: canonicalSvg },
      { file: "apple-touch-icon.png", size: 180, svg: fullBleedSvg },
      { file: "android-chrome-192x192.png", size: 192, svg: canonicalSvg },
      { file: "android-chrome-512x512.png", size: 512, svg: canonicalSvg },
    ];

    for (const target of targets) {
      renderSvgToPng(
        chromeBin,
        tmpDir,
        target.svg,
        target.size,
        path.join(PUBLIC_DIR, target.file),
      );
    }

    const icoEntries = [16, 32, 48].map((size) => ({
      size,
      data: readFileSync(path.join(PUBLIC_DIR, `favicon-${size}x${size}.png`)),
    }));
    writeFileSync(path.join(PUBLIC_DIR, "favicon.ico"), packPngsToIco(icoEntries));

    console.log(`Generated YOAO product icons (${accent}) in ${PUBLIC_DIR}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
