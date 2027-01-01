# `@yoao/plugin-sdk`

English | [简体中文](README.zh-CN.md)

Zero-dependency Node.js (`>=20`), browser, and Web Worker TypeScript/ESM SDK for YOAO plugins. See [packages/README.md](../README.md) for workspace layout and package boundaries.

## Entry points

| Import path                  | Runtime                                          | Purpose                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@yoao/plugin-sdk`           | Node.js (uses `node:crypto`)                     | Full manifest validation, Ed25519 manifest signing/verification (`signPluginManifest`, `verifyPluginSignature`), auth helpers (`verifyBearerToken`, `readSecret`), and the `yoao-plugin-js` CLI                |
| `@yoao/plugin-sdk/contracts` | Browser / Edge / Node (no Node globals)          | Pure contract constants, manifest and UI view validators (`validateManifest`, `validateThemeTokens`, `validateUiView`, `validateBoundedInputSchema`, `validateSandboxUiTree`), and trainer protocol validators |
| `@yoao/plugin-sdk/sandbox`   | Sandboxed Web Worker / Browser (no Node globals) | Workbench panel worker runtime (`createSandboxPanel`), bridge version checks, and sandbox UI tree validation                                                                                                   |

## Quick start

### 1. Declarative theme validation (`theme`)

```sh
yoao-plugin init --type theme ./my-theme-plugin
npm install -D @yoao/plugin-sdk
npx yoao-plugin-js validate ./my-theme-plugin/manifest.json
npx yoao-plugin-js validate-theme ./my-theme-plugin/tokens.json
```

### 2. Sandboxed workbench panel (`workbench`)

Generate a buildable panel project containing `src/panel.worker.mjs`, `manifest.template.json`, `package.json`, and `build-panel.mjs`:

```sh
yoao-plugin init --type workbench ./my-workbench-panel
cd ./my-workbench-panel
npm install
npm run build
npm run validate
```

- The default build bundles `src/panel.worker.mjs` into `dist/panel.worker.js`, computes the real `sha256` and `size_bytes`, writes `dist/manifest.json`, and signs `dist/my-workbench-panel.zip` with a local ephemeral key (`key_id: "ephemeral-demo"`). Private keys are never packed into the ZIP.
- For host installation under publisher trust, pass `--private-key <path/to/ed25519.pem> --key-id <author-key>` (or set `YOAO_PLUGIN_SIGNING_KEY_FILE`) and have a platform administrator trust the matching public key.

### 3. Browser-safe contract validation

```ts
import { validateManifest, validateThemeTokens, validateUiView } from "@yoao/plugin-sdk/contracts";
```

## Testing

From `packages/plugin-sdk-js`:

```sh
node --test test/*.test.mjs
```

From the repository root:

```sh
node --test packages/plugin-sdk-js/test/*.test.mjs
```

## License

First-party source in this package is licensed under the [MIT License](LICENSE). Third-party dependencies and plugin assets retain their own licenses and terms.
