"""Pure-stdlib scaffolding for a buildable sandboxed workbench panel plugin."""

from __future__ import annotations

import json
from pathlib import Path
import re

from yoao_plugin_sdk._version import __version__
from yoao_plugin_sdk.manifest import EXTENSION_MANIFEST_SCHEMA


def _slugify(name: str) -> str:
    cleaned = re.sub(r"[^a-z0-9-]+", "-", name.strip().lower().replace("_", "-")).strip(
        "-"
    )
    return cleaned or "workbench-panel"


def _npm_version_spec(pep440_version: str) -> str:
    semver = re.sub(r"rc(\d+)$", r"-rc.\1", pep440_version)
    return f"^{semver}"


def init_workbench_project(directory: Path) -> None:
    slug = _slugify(directory.name)
    display_name = directory.name.strip() or "Workbench Panel"
    directory.mkdir(parents=True, exist_ok=False)
    src_dir = directory / "src"
    src_dir.mkdir(parents=True, exist_ok=True)

    package_json = {
        "name": slug,
        "version": "0.1.0",
        "private": True,
        "type": "module",
        "scripts": {
            "build": "node build-panel.mjs",
            "validate": "yoao-plugin-js validate dist/manifest.json",
        },
        "devDependencies": {
            "@yoao/plugin-sdk": _npm_version_spec(__version__),
            "esbuild": "^0.25.12",
        },
    }
    (directory / "package.json").write_text(
        json.dumps(package_json, indent=2) + "\n",
        encoding="utf-8",
    )

    manifest_template = {
        "manifest_schema": EXTENSION_MANIFEST_SCHEMA,
        "extension_point": "workbench",
        "plugin_id": f"custom.workbench.{slug}",
        "version": "0.1.0",
        "display_name": display_name,
        "description": f"Sandboxed YOAO workbench panel plugin ({display_name}).",
        "publisher": "Custom Publisher",
        "license": "MIT",
        "protocol_version": "yoao-workbench/v1",
        "capabilities": ["workbench_panel"],
        "ui": {
            "panels": [
                {
                    "id": slug,
                    "title": display_name[:32],
                    "slot": "workbench.inspector",
                    "renderer": "webview",
                    "contexts": [
                        "annotate:image",
                        "review:image",
                        "annotate:video",
                        "review:video",
                    ],
                    "sandbox": {
                        "entry": "panel.worker.js",
                        "media_type": "application/javascript",
                        "targets": ["web", "desktop"],
                        "bridge_version": "1.1",
                        "required_capabilities": [
                            "summary.read",
                            "action.focus_annotation",
                        ],
                        "data_source": "task_summary",
                        "summary_fields": {"fields": ["label", "frame_index"]},
                        "allowed_actions": ["focus_annotation"],
                    },
                }
            ],
            "rpc_methods": [],
        },
    }
    (directory / "manifest.template.json").write_text(
        json.dumps(manifest_template, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    (src_dir / "panel.worker.mjs").write_text(
        f"""import {{
  PLUGIN_UI_SANDBOX_UI_PROTOCOL,
  createSandboxPanel,
}} from "@yoao/plugin-sdk/sandbox";

const PANEL_HEADLINE = {json.dumps(display_name)};

createSandboxPanel({{
  onInit() {{
    return {{ filter: "", selectedRef: null, items: [] }};
  }},
  onContext(ctx, state) {{
    const items = ctx.summary.items;
    const nextState = {{
      filter: state?.filter ?? "",
      selectedRef: items[0]?.action_ref ?? null,
      items,
    }};
    return {{ state: nextState, tree: buildTree(nextState) }};
  }},
  onEvent(evt, state) {{
    const next = {{ ...(state ?? {{ filter: "", selectedRef: null, items: [] }}) }};
    if (evt.event_id === "filter" && typeof evt.value === "string") {{
      next.filter = evt.value;
    }} else if (typeof evt.event_id === "string" && evt.event_id.startsWith("select:")) {{
      next.selectedRef = evt.event_id.slice("select:".length);
    }} else if (evt.event_id === "reset") {{
      next.filter = "";
      next.selectedRef = next.items[0]?.action_ref ?? null;
    }}
    return {{ state: next, tree: buildTree(next) }};
  }},
}});

function buildTree(state) {{
  const query = state.filter.trim().toLowerCase();
  const visible = state.items.filter((item) => {{
    if (!query) return true;
    return String(item.label ?? "")
      .toLowerCase()
      .includes(query);
  }});
  const selected =
    visible.find((item) => item.action_ref === state.selectedRef) ?? visible[0] ?? null;
  return {{
    protocol: PLUGIN_UI_SANDBOX_UI_PROTOCOL,
    root: {{
      type: "stack",
      direction: "vertical",
      gap: "sm",
      children: [
        {{
          type: "text",
          text: `${{PANEL_HEADLINE}} (${{visible.length}}/${{state.items.length}})`,
        }},
        {{
          type: "input",
          label: "Filter label",
          input_type: "search",
          value: state.filter,
          placeholder: "Type a label",
          event_id: "filter",
        }},
        {{
          type: "button",
          label: "Reset filter",
          event_id: "reset",
        }},
        {{
          type: "list",
          items: visible.map((item, idx) => ({{
            id: item.action_ref ?? `row-${{idx}}`,
            title: item.label?.replace(/\\s+/g, " ").trim().slice(0, 128).trimEnd() || "Unlabeled",
            subtitle: item.frame_index != null ? `Frame ${{item.frame_index}}` : undefined,
            selected: selected === item,
            event_id: item.action_ref ? `select:${{item.action_ref}}` : undefined,
          }})),
          empty_text: "No matching annotations",
        }},
      ],
    }},
    host_actions: selected?.action_ref
      ? [
          {{
            id: "locate-selected",
            label: "Locate annotation",
            action_ref: selected.action_ref,
            style: "primary",
          }},
        ]
      : [],
  }};
}}
""",
        encoding="utf-8",
    )

    (directory / "build-panel.mjs").write_text(
        f"""import {{ execFileSync }} from "node:child_process";
import {{ createHash, generateKeyPairSync }} from "node:crypto";
import {{ existsSync, mkdirSync, readFileSync, rmSync, writeFileSync }} from "node:fs";
import {{ dirname, join, resolve }} from "node:path";
import {{ fileURLToPath }} from "node:url";
import {{ signPluginManifest, validateManifest }} from "@yoao/plugin-sdk";

const rootDir = dirname(fileURLToPath(import.meta.url));
const distDir = join(rootDir, "dist");

function parseArgs(argv) {{
  let output = join(distDir, "{slug}.zip");
  let privateKeyPath = process.env.YOAO_PLUGIN_SIGNING_KEY_FILE || null;
  let keyId = process.env.YOAO_PLUGIN_SIGNING_KEY_ID || null;
  for (let i = 0; i < argv.length; i += 1) {{
    const arg = argv[i];
    if (arg === "--output" && argv[i + 1]) {{
      output = resolve(argv[++i]);
    }} else if (arg === "--private-key" && argv[i + 1]) {{
      privateKeyPath = resolve(argv[++i]);
    }} else if (arg === "--key-id" && argv[i + 1]) {{
      keyId = argv[++i];
    }} else if (!arg.startsWith("-")) {{
      output = resolve(arg);
    }} else {{
      throw new Error(`Unsupported option: ${{arg}}`);
    }}
  }}
  return {{ output, privateKeyPath, keyId }};
}}

function resolveEsbuildBinary() {{
  if (process.env.ESBUILD_BINARY_PATH) {{
    return process.env.ESBUILD_BINARY_PATH;
  }}
  const localBin = join(rootDir, "node_modules", ".bin", "esbuild");
  if (existsSync(localBin)) {{
    return localBin;
  }}
  return "esbuild";
}}

const {{ output, privateKeyPath, keyId }} = parseArgs(process.argv.slice(2));
const worker = execFileSync(resolveEsbuildBinary(), [
  join(rootDir, "src", "panel.worker.mjs"),
  "--bundle",
  "--platform=browser",
  "--format=iife",
  "--target=es2020",
]);

const workerSha256 = createHash("sha256").update(worker).digest("hex");
const manifest = JSON.parse(readFileSync(join(rootDir, "manifest.template.json"), "utf8"));
manifest.ui.panels[0].sandbox.sha256 = workerSha256;
manifest.ui.panels[0].sandbox.size_bytes = worker.length;
validateManifest(manifest);

let signingKey;
let resolvedKeyId;
let ephemeralPublicPem = null;
if (privateKeyPath) {{
  signingKey = readFileSync(privateKeyPath, "utf8");
  resolvedKeyId = keyId || "author-key";
}} else {{
  const pair = generateKeyPairSync("ed25519");
  signingKey = pair.privateKey;
  resolvedKeyId = "ephemeral-demo";
  ephemeralPublicPem = pair.publicKey.export({{ type: "spki", format: "pem" }}).toString();
}}

const signature = signPluginManifest(manifest, {{
  privateKeyPem: signingKey,
  keyId: resolvedKeyId,
}});

rmSync(distDir, {{ recursive: true, force: true }});
mkdirSync(distDir, {{ recursive: true }});
writeFileSync(join(distDir, "panel.worker.js"), worker);
writeFileSync(join(distDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\\n");
writeFileSync(join(distDir, "manifest.sig.json"), JSON.stringify(signature, null, 2) + "\\n");
if (ephemeralPublicPem) {{
  writeFileSync(join(distDir, "ephemeral-public.pem"), ephemeralPublicPem);
}}
const zipBytes = execFileSync(
  "zip",
  ["-qX", "-", "manifest.json", "manifest.sig.json", "panel.worker.js"],
  {{ cwd: distDir }},
);
mkdirSync(dirname(output), {{ recursive: true }});
writeFileSync(output, zipBytes);
console.log(
  `Built ${{output}} (panel.worker.js: ${{worker.length}} bytes, sha256: ${{workerSha256}}, key_id: ${{signature.key_id}})`,
);
""",
        encoding="utf-8",
    )


__all__ = ["init_workbench_project"]
