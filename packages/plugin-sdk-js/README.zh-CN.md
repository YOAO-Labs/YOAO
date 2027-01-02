# `@yoao/plugin-sdk`

[English](README.md) | 简体中文

零运行时依赖的 Node.js（`>=20`）、浏览器与 Web Worker TypeScript/ESM YOAO 插件开发包。目录与打包边界请参阅 [packages/README.md](../README.md)。

## 三个导出入口

| 入口                         | 运行环境                                     | 用途                                                                                                                                                                   |
| ---------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@yoao/plugin-sdk`           | Node.js（含 `node:crypto`）                  | 完整清单校验、Ed25519 清单签名/验签（`signPluginManifest`、`verifyPluginSignature`）、鉴权辅助（`verifyBearerToken`、`readSecret`）与 `yoao-plugin-js` CLI             |
| `@yoao/plugin-sdk/contracts` | 浏览器 / 边缘 / Node（零 Node 全局依赖）     | 纯契约常量、清单与 UI 视图校验器（`validateManifest`、`validateThemeTokens`、`validateUiView`、`validateBoundedInputSchema`、`validateSandboxUiTree`）与训练器协议校验 |
| `@yoao/plugin-sdk/sandbox`   | 沙箱 Web Worker / 浏览器（零 Node 全局依赖） | 工作台面板运行时（`createSandboxPanel`）、桥接版本校验与沙箱 UI 树校验                                                                                                 |

## 快速开始

### 1. 声明式主题校验（`theme`）

```sh
yoao-plugin init --type theme ./my-theme-plugin
npx --yes --package=@yoao/plugin-sdk yoao-plugin-js validate ./my-theme-plugin/manifest.json
npx --yes --package=@yoao/plugin-sdk yoao-plugin-js validate-theme ./my-theme-plugin/tokens.json
```

或作为项目依赖安装后直接运行：

```sh
npm install -D @yoao/plugin-sdk
npx yoao-plugin-js validate ./my-theme-plugin/manifest.json
npx yoao-plugin-js validate-theme ./my-theme-plugin/tokens.json
```

### 2. 工作台沙箱面板（`workbench`）

使用 `yoao-plugin init --type workbench ./my-workbench-panel` 生成包含 `src/panel.worker.mjs`、`manifest.template.json`、`package.json` 和 `build-panel.mjs` 的可构建工程：

```sh
yoao-plugin init --type workbench ./my-workbench-panel
cd ./my-workbench-panel
npm install
npm run build
npm run validate
```

- 默认构建会打包 `src/panel.worker.mjs` -> `dist/panel.worker.js`，从真实产物计算 `sha256` 与 `size_bytes`，写入 `dist/manifest.json`，并用本地临时密钥（`key_id: "ephemeral-demo"`）签署生成 `dist/my-workbench-panel.zip`（私钥绝不写入 ZIP）。
- 发布或向受管宿主安装时，通过 `--private-key <path/to/ed25519.pem> --key-id <author-key>`（或环境变量 `YOAO_PLUGIN_SIGNING_KEY_FILE`）使用作者签名私钥，并将对应公钥交由平台管理员登记为信任发布者密钥。

### 3. 浏览器安全契约导入

```ts
import { validateManifest, validateThemeTokens, validateUiView } from "@yoao/plugin-sdk/contracts";
```

## 测试

在 `packages/plugin-sdk-js` 目录下运行：

```sh
node --test test/*.test.mjs
```

或在仓库根目录运行：

```sh
node --test packages/plugin-sdk-js/test/*.test.mjs
```

## 许可证

本包第一方源码采用 [MIT License](LICENSE)。第三方依赖与插件资产保留各自原有的许可证与条款。
