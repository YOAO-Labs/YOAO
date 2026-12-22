import {
  type DetectedPluginFile,
  type LocalizedPluginMarkdown,
  type PluginExecutionProfile,
  type PluginPackageInspection,
  type StaticCatalogPluginManifest,
} from "./pluginMarketTypes";
import { buildLocalizedMarkdown, inferFallbackDocLocale } from "./remoteCatalogMerge";

export interface UrlPluginQuickSample {
  slug: string;
  label: string;
  badgeText: string;
  url: string;
}

export const URL_PLUGIN_QUICK_SAMPLES: readonly UrlPluginQuickSample[] = [
  {
    slug: "labelme",
    label: "LabelMe JSON 适配器",
    badgeText: "官方子路径 · manifest.json",
    url: "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/format-adapter/labelme-json",
  },
  {
    slug: "bad-token",
    label: "内嵌凭据违规链接",
    badgeText: "安全拦截示例",
    url: "https://ghp_9xSecretToken82a@github.com/internal-lab/private-theme.git",
  },
];

function deterministicHash(seed: string): string {
  let h1 = 0xdeadbeef ^ seed.length;
  let h2 = 0x41c6ce57 ^ seed.length;
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const parts: string[] = [];
  for (let round = 0; round < 8; round += 1) {
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    parts.push((((h1 >>> 0) ^ round) >>> 0).toString(16).padStart(8, "0"));
  }
  return parts.join("").slice(0, 64);
}

interface BuiltinPluginDocs {
  readme: LocalizedPluginMarkdown;
  install: LocalizedPluginMarkdown;
}

const BUILTIN_PLUGIN_DOCS: Readonly<Record<string, BuiltinPluginDocs>> = {
  "yoao.theme.github": {
    readme: {
      zhCn: `# GitHub Primer 主题插件

[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)

\`yoao.theme.github\` 为 YOAO 标注平台提供官方维护的 GitHub Primer 亮色与暗色双模声明式主题，遵循 \`yoao-theme/v1\` 协议。它仅覆写 \`--sc-*\` 语义界面令牌，不会修改工作台图像、视频与 3D 点云的标注类别色。

## 特性

- **原生明暗双色**：同时提供 GitHub Primer Light（背景 \`#ffffff\`、卡片 \`#f6f8fa\`、主色 \`#0969da\`）与 GitHub Primer Dark（背景 \`#0d1117\`、卡片 \`#161b22\`、主色 \`#1f6feb\`、焦点环 \`#58a6ff\`），自动跟随系统或平台外观切换。
- **WCAG 2.2 AA 对比度**：正文、次级元数据、主操作控件与输入边界在明暗双模下均满足 AA 对比度要求。
- **个人零脚本隔离**：纯 JSON 令牌覆写并通过 \`yoao-theme/v1\` 白名单校验，仅写入当前账号偏好，不影响团队其他成员。

## 许可证

采用 [MIT](../../../LICENSE) 许可证。
`,
      en: `# GitHub Primer Theme Plugin

English | [简体中文](README.zh-CN.md) | [Installation Guide](INSTALL.md)

\`yoao.theme.github\` provides an official GitHub Primer Light and Dark declarative theme for YOAO under \`yoao-theme/v1\`. It overrides only \`--sc-*\` semantic UI tokens and never alters workbench annotation class colors for images, videos, or 3D point clouds.

## Highlights

- **Dual Light and Dark palettes**: Ships GitHub Primer Light (background \`#ffffff\`, card \`#f6f8fa\`, primary \`#0969da\`) and GitHub Primer Dark (background \`#0d1117\`, card \`#161b22\`, primary \`#1f6feb\`, focus ring \`#58a6ff\`), switching automatically with the app appearance.
- **WCAG 2.2 AA contrast**: Body text, muted metadata, primary controls, and input borders meet AA contrast requirements across both modes.
- **Personal zero-script isolation**: Pure JSON token overrides validated by the \`yoao-theme/v1\` allowlist, saved per account without affecting teammates.

## License

Licensed under [MIT](../../../LICENSE).
`,
    },
    install: {
      zhCn: `# GitHub Primer 主题安装与启用

[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)

## 在插件市场中启用

1. 在 YOAO 中打开**插件市场**，在主题插件分类下找到 **GitHub**（\`yoao.theme.github\`）。
2. 点击**启用**即可将主题应用到当前账号。切换应用亮色或暗色外观时，YOAO 会自动切换对应的主题令牌。
3. 可随时在**插件市场**或个人外观偏好中停用本主题或切换为其他主题。

## 通过 URL 导入

如果当前实例目录尚未收录该插件，请打开**插件市场**，选择**通过 URL 导入**并输入以下仓库目录地址：

\`\`\`text
https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/github
\`\`\`

YOAO 会拉取 \`manifest.json\` 与 \`tokens.json\`，按 \`yoao-theme/v1\` 规则校验所有 \`--sc-*\` 令牌键名，随后即可在当前账号中启用。

## 作用域与安全边界

- **纯声明式数据（\`execution: "data"\`）**：仅包含 \`tokens.json\` 中的纯 CSS \`--sc-*\` 令牌、\`manifest.json\` 与图标资源，不执行任何脚本或服务端进程。
- **令牌白名单**：通过 \`yoao-theme/v1\` 白名单校验，仅覆写 \`--sc-*\` 语义界面令牌，不改动工作台标注类别颜色。
- **个人偏好与无损回退**：启用状态仅保存于当前账号偏好且无需管理员审批，停用插件后无损回退至 YOAO 默认系统主题。
`,
      en: `# GitHub Primer Theme Installation

English | [简体中文](INSTALL.zh-CN.md) | [Plugin Overview](README.md)

## Enabling from the Plugin Market

1. Open **Plugin Market** in YOAO and select **GitHub** (\`yoao.theme.github\`) under theme plugins.
2. Select **Enable** to apply the theme to your account. YOAO switches between Light and Dark tokens automatically when you change the app appearance.
3. Disable or switch to another theme at any time from **Plugin Market** or your appearance preferences.

## Importing via URL

If the plugin is not listed in your instance catalog, open **Plugin Market**, choose **Import from URL**, and enter this repository directory URL:

\`\`\`text
https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/github
\`\`\`

YOAO fetches \`manifest.json\` and \`tokens.json\`, validates all \`--sc-*\` keys against \`yoao-theme/v1\`, and makes the theme available to your account.

## Scope and security

- **Declarative data only (\`execution: "data"\`)**: Uses pure CSS \`--sc-*\` tokens from \`tokens.json\` with \`manifest.json\` and an icon asset, executing no scripts or server processes.
- **Token allowlist**: Passes \`yoao-theme/v1\` allowlist validation and overrides only \`--sc-*\` semantic UI tokens without changing workbench annotation class colors.
- **Per-account preference and fallback**: Saves selection to your personal account preferences without administrator approval, and disabling the plugin restores the default YOAO theme without data loss.
`,
    },
  },
  "yoao.theme.gruvbox": {
    readme: {
      zhCn: `# Gruvbox Retro 主题插件

[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)

\`yoao.theme.gruvbox\` 为 YOAO 标注平台提供经典的 Gruvbox 暖复古亮色与暗色双模声明式主题，遵循 \`yoao-theme/v1\` 协议。它仅覆写 \`--sc-*\` 语义界面令牌，不会修改工作台图像、视频与 3D 点云的标注类别色。

## 特性

- **暖复古明暗双色**：同时提供柔和抗眩光亮色（背景 \`#fbf1c7\`、卡片 \`#f2e5bc\`、主色 \`#9d0006\`、焦点环 \`#b57614\`）与温暖低蓝光暗色（背景 \`#1d2021\`、卡片 \`#282828\`、主色 \`#d79921\`、焦点环 \`#fabd2f\`），自动跟随系统或平台外观切换。
- **WCAG 2.2 AA 对比度**：正文、次级元数据、主操作控件与输入边界均重新校准，在明暗双模下满足 AA 对比度要求。
- **个人零脚本隔离**：纯 JSON 令牌覆写并通过 \`yoao-theme/v1\` 白名单校验，仅写入当前账号偏好，不影响团队其他成员。

## 许可证

采用 [MIT](../../../LICENSE) 许可证。
`,
      en: `# Gruvbox Retro Theme Plugin

English | [简体中文](README.zh-CN.md) | [Installation Guide](INSTALL.md)

\`yoao.theme.gruvbox\` provides a classic Gruvbox warm retro Light and Dark declarative theme for YOAO under \`yoao-theme/v1\`. It overrides only \`--sc-*\` semantic UI tokens and never alters workbench annotation class colors for images, videos, or 3D point clouds.

## Highlights

- **Warm Light and Dark palettes**: Ships low-glare parchment Light (background \`#fbf1c7\`, card \`#f2e5bc\`, primary \`#9d0006\`, focus ring \`#b57614\`) and low-blue-light charcoal Dark (background \`#1d2021\`, card \`#282828\`, primary \`#d79921\`, focus ring \`#fabd2f\`), switching automatically with the app appearance.
- **WCAG 2.2 AA contrast**: Body text, muted metadata, primary controls, and input borders are calibrated to satisfy AA contrast requirements across both modes.
- **Personal zero-script isolation**: Pure JSON token overrides validated by the \`yoao-theme/v1\` allowlist, saved per account without affecting teammates.

## License

Licensed under [MIT](../../../LICENSE).
`,
    },
    install: {
      zhCn: `# Gruvbox Retro 主题安装与启用

[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)

## 在插件市场中启用

1. 在 YOAO 中打开**插件市场**，在主题插件分类下找到 **Gruvbox**（\`yoao.theme.gruvbox\`）。
2. 点击**启用**即可将主题应用到当前账号。切换应用亮色或暗色外观时，YOAO 会自动切换对应的主题令牌。
3. 可随时在**插件市场**或个人外观偏好中停用本主题或切换为其他主题。

## 通过 URL 导入

如果当前实例目录尚未收录该插件，请打开**插件市场**，选择**通过 URL 导入**并输入以下仓库目录地址：

\`\`\`text
https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/gruvbox
\`\`\`

YOAO 会拉取 \`manifest.json\` 与 \`tokens.json\`，按 \`yoao-theme/v1\` 规则校验所有 \`--sc-*\` 令牌键名，随后即可在当前账号中启用。

## 作用域与安全边界

- **纯声明式数据（\`execution: "data"\`）**：仅包含 \`tokens.json\` 中的纯 CSS \`--sc-*\` 令牌、\`manifest.json\` 与图标资源，不执行任何脚本或服务端进程。
- **令牌白名单**：通过 \`yoao-theme/v1\` 白名单校验，仅覆写 \`--sc-*\` 语义界面令牌，不改动工作台标注类别颜色。
- **个人偏好与无损回退**：启用状态仅保存于当前账号偏好且无需管理员审批，停用插件后无损回退至 YOAO 默认系统主题。
`,
      en: `# Gruvbox Retro Theme Installation

English | [简体中文](INSTALL.zh-CN.md) | [Plugin Overview](README.md)

## Enabling from the Plugin Market

1. Open **Plugin Market** in YOAO and select **Gruvbox** (\`yoao.theme.gruvbox\`) under theme plugins.
2. Select **Enable** to apply the theme to your account. YOAO switches between Light and Dark tokens automatically when you change the app appearance.
3. Disable or switch to another theme at any time from **Plugin Market** or your appearance preferences.

## Importing via URL

If the plugin is not listed in your instance catalog, open **Plugin Market**, choose **Import from URL**, and enter this repository directory URL:

\`\`\`text
https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/gruvbox
\`\`\`

YOAO fetches \`manifest.json\` and \`tokens.json\`, validates all \`--sc-*\` keys against \`yoao-theme/v1\`, and makes the theme available to your account.

## Scope and security

- **Declarative data only (\`execution: "data"\`)**: Uses pure CSS \`--sc-*\` tokens from \`tokens.json\` with \`manifest.json\` and an icon asset, executing no scripts or server processes.
- **Token allowlist**: Passes \`yoao-theme/v1\` allowlist validation and overrides only \`--sc-*\` semantic UI tokens without changing workbench annotation class colors.
- **Per-account preference and fallback**: Saves selection to your personal account preferences without administrator approval, and disabling the plugin restores the default YOAO theme without data loss.
`,
    },
  },
  "yoao.theme.catppuccin": {
    readme: {
      zhCn: `# Catppuccin 主题插件

[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)

\`yoao.theme.catppuccin\` 为 YOAO 标注平台提供 Catppuccin Latte（亮色）与 Catppuccin Mocha（暗色）双模粉彩声明式主题，遵循 \`yoao-theme/v1\` 协议。它仅覆写 \`--sc-*\` 语义界面令牌，不会修改工作台图像、视频与 3D 点云的标注类别色。

## 特性

- **Latte 与 Mocha 双色**：同时提供 Catppuccin Latte 亮色（背景 \`#eff1f5\`、卡片 \`#ffffff\`、主色 \`#722ed1\`、焦点环 \`#8839ef\`）与 Catppuccin Mocha 暗色（背景 \`#181825\`、卡片 \`#1e1e2e\`、主色与焦点环 \`#cba6f7\`），以 Mauve 紫调搭配中性面板并自动跟随系统或平台外观切换。
- **WCAG 2.2 AA 对比度**：正文、次级元数据、主操作控件与输入边界在明暗双模下均满足 AA 对比度要求。
- **个人零脚本隔离**：纯 JSON 令牌覆写并通过 \`yoao-theme/v1\` 白名单校验，仅写入当前账号偏好，不影响团队其他成员。

## 许可证

采用 [MIT](../../../LICENSE) 许可证。
`,
      en: `# Catppuccin Theme Plugin

English | [简体中文](README.zh-CN.md) | [Installation Guide](INSTALL.md)

\`yoao.theme.catppuccin\` provides Catppuccin Latte (Light) and Catppuccin Mocha (Dark) pastel declarative themes for YOAO under \`yoao-theme/v1\`. It overrides only \`--sc-*\` semantic UI tokens and never alters workbench annotation class colors for images, videos, or 3D point clouds.

## Highlights

- **Latte and Mocha palettes**: Ships Catppuccin Latte Light (background \`#eff1f5\`, card \`#ffffff\`, primary \`#722ed1\`, focus ring \`#8839ef\`) and Catppuccin Mocha Dark (background \`#181825\`, card \`#1e1e2e\`, primary and focus ring \`#cba6f7\`), pairing mauve accents with neutral surfaces and switching automatically with the app appearance.
- **WCAG 2.2 AA contrast**: Body text, muted metadata, primary controls, and input borders meet AA contrast requirements across both modes.
- **Personal zero-script isolation**: Pure JSON token overrides validated by the \`yoao-theme/v1\` allowlist, saved per account without affecting teammates.

## License

Licensed under [MIT](../../../LICENSE).
`,
    },
    install: {
      zhCn: `# Catppuccin 主题安装与启用

[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)

## 在插件市场中启用

1. 在 YOAO 中打开**插件市场**，在主题插件分类下找到 **Catppuccin**（\`yoao.theme.catppuccin\`）。
2. 点击**启用**即可将主题应用到当前账号。切换应用亮色或暗色外观时，YOAO 会自动切换对应的主题令牌。
3. 可随时在**插件市场**或个人外观偏好中停用本主题或切换为其他主题。

## 通过 URL 导入

如果当前实例目录尚未收录该插件，请打开**插件市场**，选择**通过 URL 导入**并输入以下仓库目录地址：

\`\`\`text
https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/catppuccin
\`\`\`

YOAO 会拉取 \`manifest.json\` 与 \`tokens.json\`，按 \`yoao-theme/v1\` 规则校验所有 \`--sc-*\` 令牌键名，随后即可在当前账号中启用。

## 作用域与安全边界

- **纯声明式数据（\`execution: "data"\`）**：仅包含 \`tokens.json\` 中的纯 CSS \`--sc-*\` 令牌、\`manifest.json\` 与图标资源，不执行任何脚本或服务端进程。
- **令牌白名单**：通过 \`yoao-theme/v1\` 白名单校验，仅覆写 \`--sc-*\` 语义界面令牌，不改动工作台标注类别颜色。
- **个人偏好与无损回退**：启用状态仅保存于当前账号偏好且无需管理员审批，停用插件后无损回退至 YOAO 默认系统主题。
`,
      en: `# Catppuccin Theme Installation

English | [简体中文](INSTALL.zh-CN.md) | [Plugin Overview](README.md)

## Enabling from the Plugin Market

1. Open **Plugin Market** in YOAO and select **Catppuccin** (\`yoao.theme.catppuccin\`) under theme plugins.
2. Select **Enable** to apply the theme to your account. YOAO switches between Light and Dark tokens automatically when you change the app appearance.
3. Disable or switch to another theme at any time from **Plugin Market** or your appearance preferences.

## Importing via URL

If the plugin is not listed in your instance catalog, open **Plugin Market**, choose **Import from URL**, and enter this repository directory URL:

\`\`\`text
https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/catppuccin
\`\`\`

YOAO fetches \`manifest.json\` and \`tokens.json\`, validates all \`--sc-*\` keys against \`yoao-theme/v1\`, and makes the theme available to your account.

## Scope and security

- **Declarative data only (\`execution: "data"\`)**: Uses pure CSS \`--sc-*\` tokens from \`tokens.json\` with \`manifest.json\` and an icon asset, executing no scripts or server processes.
- **Token allowlist**: Passes \`yoao-theme/v1\` allowlist validation and overrides only \`--sc-*\` semantic UI tokens without changing workbench annotation class colors.
- **Per-account preference and fallback**: Saves selection to your personal account preferences without administrator approval, and disabling the plugin restores the default YOAO theme without data loss.
`,
    },
  },
  "yoao.theme.nord": {
    readme: {
      zhCn: `# Nord Arctic 主题插件

[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)

\`yoao.theme.nord\` 为 YOAO 标注平台提供 Nord Snow Storm（亮色）与 Polar Night（暗色）极地蓝灰双模声明式主题，遵循 \`yoao-theme/v1\` 协议。它仅覆写 \`--sc-*\` 语义界面令牌，不会修改工作台图像、视频与 3D 点云的标注类别色。

## 特性

- **Snow Storm 与 Polar Night 双色**：同时提供 Nord Snow Storm 亮色（背景 \`#eceff4\`、卡片 \`#f8fafc\`、主色 \`#4c6b94\`、焦点环 \`#5e81ac\`）与 Polar Night 暗色（背景 \`#242933\`、卡片 \`#2e3440\`、主色与焦点环 \`#88c0d0\`），自动跟随系统或平台外观切换。
- **WCAG 2.2 AA 对比度**：正文、次级元数据、主操作控件与输入边界在明暗双模下均满足 AA 对比度要求。
- **个人零脚本隔离**：纯 JSON 令牌覆写并通过 \`yoao-theme/v1\` 白名单校验，仅写入当前账号偏好，不影响团队其他成员。

## 许可证

采用 [MIT](../../../LICENSE) 许可证。
`,
      en: `# Nord Arctic Theme Plugin

English | [简体中文](README.zh-CN.md) | [Installation Guide](INSTALL.md)

\`yoao.theme.nord\` provides Nord Snow Storm (Light) and Polar Night (Dark) arctic blue-gray declarative themes for YOAO under \`yoao-theme/v1\`. It overrides only \`--sc-*\` semantic UI tokens and never alters workbench annotation class colors for images, videos, or 3D point clouds.

## Highlights

- **Snow Storm and Polar Night palettes**: Ships Nord Snow Storm Light (background \`#eceff4\`, card \`#f8fafc\`, primary \`#4c6b94\`, focus ring \`#5e81ac\`) and Polar Night Dark (background \`#242933\`, card \`#2e3440\`, primary and focus ring \`#88c0d0\`), switching automatically with the app appearance.
- **WCAG 2.2 AA contrast**: Body text, muted metadata, primary controls, and input borders meet AA contrast requirements across both modes.
- **Personal zero-script isolation**: Pure JSON token overrides validated by the \`yoao-theme/v1\` allowlist, saved per account without affecting teammates.

## License

Licensed under [MIT](../../../LICENSE).
`,
    },
    install: {
      zhCn: `# Nord Arctic 主题安装与启用

[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)

## 在插件市场中启用

1. 在 YOAO 中打开**插件市场**，在主题插件分类下找到 **Nord**（\`yoao.theme.nord\`）。
2. 点击**启用**即可将主题应用到当前账号。切换应用亮色或暗色外观时，YOAO 会自动切换对应的主题令牌。
3. 可随时在**插件市场**或个人外观偏好中停用本主题或切换为其他主题。

## 通过 URL 导入

如果当前实例目录尚未收录该插件，请打开**插件市场**，选择**通过 URL 导入**并输入以下仓库目录地址：

\`\`\`text
https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/nord
\`\`\`

YOAO 会拉取 \`manifest.json\` 与 \`tokens.json\`，按 \`yoao-theme/v1\` 规则校验所有 \`--sc-*\` 令牌键名，随后即可在当前账号中启用。

## 作用域与安全边界

- **纯声明式数据（\`execution: "data"\`）**：仅包含 \`tokens.json\` 中的纯 CSS \`--sc-*\` 令牌、\`manifest.json\` 与图标资源，不执行任何脚本或服务端进程。
- **令牌白名单**：通过 \`yoao-theme/v1\` 白名单校验，仅覆写 \`--sc-*\` 语义界面令牌，不改动工作台标注类别颜色。
- **个人偏好与无损回退**：启用状态仅保存于当前账号偏好且无需管理员审批，停用插件后无损回退至 YOAO 默认系统主题。
`,
      en: `# Nord Arctic Theme Installation

English | [简体中文](INSTALL.zh-CN.md) | [Plugin Overview](README.md)

## Enabling from the Plugin Market

1. Open **Plugin Market** in YOAO and select **Nord** (\`yoao.theme.nord\`) under theme plugins.
2. Select **Enable** to apply the theme to your account. YOAO switches between Light and Dark tokens automatically when you change the app appearance.
3. Disable or switch to another theme at any time from **Plugin Market** or your appearance preferences.

## Importing via URL

If the plugin is not listed in your instance catalog, open **Plugin Market**, choose **Import from URL**, and enter this repository directory URL:

\`\`\`text
https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/nord
\`\`\`

YOAO fetches \`manifest.json\` and \`tokens.json\`, validates all \`--sc-*\` keys against \`yoao-theme/v1\`, and makes the theme available to your account.

## Scope and security

- **Declarative data only (\`execution: "data"\`)**: Uses pure CSS \`--sc-*\` tokens from \`tokens.json\` with \`manifest.json\` and an icon asset, executing no scripts or server processes.
- **Token allowlist**: Passes \`yoao-theme/v1\` allowlist validation and overrides only \`--sc-*\` semantic UI tokens without changing workbench annotation class colors.
- **Per-account preference and fallback**: Saves selection to your personal account preferences without administrator approval, and disabling the plugin restores the default YOAO theme without data loss.
`,
    },
  },
  "yoao.preset.shortcuts-cvat": {
    readme: {
      zhCn: `# CVAT 习惯快捷键预设包

[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)

\`yoao.preset.shortcuts-cvat\` 帮助习惯传统 CVAT 标注工具的团队成员零磨合切换至 YOAO 标注工作台。它以纯声明式配置映射帧步进与图层显隐快捷键，仅作用于当前登录账号。

## 键位映射对照表

| 工作台动作标识 | 功能说明 | 系统默认键位 | 本预设映射键位 |
| --- | --- | --- | --- |
| \`frame.next\` | 视频或序列前进一帧 | \`ArrowRight\` | \`F\` |
| \`frame.prev\` | 视频或序列后退一帧 | \`ArrowLeft\` | \`D\` |
| \`annotations.toggleVisibility\` | 切换全画布标注图层显隐 | \`Shift + H\` | \`H\` |

## 特性

- **个人账号隔离**：仅覆盖当前账号的工作台快捷键分支，跨设备同步且不影响项目其他成员。
- **保留键安全守卫**：不允许覆写 \`Escape\`、\`Tab\` 等浏览器与无障碍焦点逃生键。

## 许可证

采用 MIT 许可证。
`,
      en: `# CVAT Shortcut Preset Pack

English | [简体中文](README.zh-CN.md) | [Installation Guide](INSTALL.md)

\`yoao.preset.shortcuts-cvat\` helps annotators familiar with CVAT transition smoothly into the YOAO workbench. It maps frame navigation and annotation visibility actions declaratively for the signed-in account only.

## Keybinding Map

| Workbench Action | Description | Default Key | Preset Key |
| --- | --- | --- | --- |
| \`frame.next\` | Step forward one frame in video or sequence tasks | \`ArrowRight\` | \`F\` |
| \`frame.prev\` | Step backward one frame in video or sequence tasks | \`ArrowLeft\` | \`D\` |
| \`annotations.toggleVisibility\` | Toggle visibility of all annotation layers on canvas | \`Shift + H\` | \`H\` |

## Highlights

- **Per-account isolation**: Writes only to your personal workbench shortcut preferences and syncs across devices without affecting teammates.
- **Reserved-key guard**: Blocks overriding browser and accessibility escape keys such as \`Escape\` and \`Tab\`.

## License

Licensed under MIT.
`,
    },
    install: {
      zhCn: `# CVAT 习惯快捷键预设安装与启用

[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)

## 在插件市场中启用

1. 在 YOAO 中打开**插件市场**，找到 **CVAT 快捷键**（\`yoao.preset.shortcuts-cvat\`）。
2. 开启右上角开关即可将键位映射同步至当前账号偏好。
3. 随时关闭开关即可一键还原 YOAO 系统默认键位。

## 作用域与排障说明

- **纯声明式数据（\`execution: "data"\`）**：不注入任何前端脚本，全角色免管理员审批即可启用。
- **手动微调兼容**：若此前在工作台快捷键面板修改过单个按键，可在启用或关闭本预设后继续按需微调。
`,
      en: `# CVAT Shortcut Preset Installation

English | [简体中文](INSTALL.zh-CN.md) | [Plugin Overview](README.md)

## Enabling from the Plugin Market

1. Open **Plugin Market** in YOAO and select **CVAT Shortcuts** (\`yoao.preset.shortcuts-cvat\`).
2. Toggle the switch in the header to apply the keybinding map to your personal preferences.
3. Toggle the switch off at any time to restore the default YOAO keybindings.

## Scope and troubleshooting

- **Declarative data only (\`execution: "data"\`)**: Injects no frontend scripts and requires no administrator approval for any role.
- **Custom override compatibility**: If you previously customized individual keys in the workbench shortcut panel, you can still fine-tune them after enabling or disabling this preset.
`,
    },
  },
};

function buildDefaultReadmeLocales(item: StaticCatalogPluginManifest): LocalizedPluginMarkdown {
  if (item.category === "ui_theme") {
    return {
      zhCn: `# ${item.displayName}

[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)

${item.summary}

## 特性

${item.capabilities.map((cap) => `- **${cap}**：严格限制在 \`--sc-*\` 语义令牌白名单内，不影响标注画布原始像素与类别颜色。`).join("\n")}

## 许可证

采用 \`${item.license}\` 许可证。
`,
      en: `# ${item.displayName}

English | [简体中文](README.zh-CN.md) | [Installation Guide](INSTALL.md)

${item.summary}

## Highlights

${item.capabilities.map((cap) => `- **${cap}**: Constrained to the \`--sc-*\` semantic UI token allowlist without altering workbench annotation canvas colors.`).join("\n")}

## License

Licensed under \`${item.license}\`.
`,
    };
  }

  if (item.category === "workbench_preset") {
    return {
      zhCn: `# ${item.displayName}

[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)

${item.summary}

## 预设亮点

${item.presetPayload.highlights.map((line) => `- ${line}`).join("\n")}

## 许可证

采用 \`${item.license}\` 许可证。
`,
      en: `# ${item.displayName}

English | [简体中文](README.zh-CN.md) | [Installation Guide](INSTALL.md)

${item.summary}

## Highlights

${item.presetPayload.highlights.map((line) => `- ${line}`).join("\n")}

## License

Licensed under \`${item.license}\`.
`,
    };
  }

  return {
    zhCn: `# ${item.displayName}

[English](README.md) | 简体中文 | [安装指南](INSTALL.zh-CN.md)

${item.summary}

## 能力与元信息

- **扩展点类型**：\`${item.backendBinding.extensionPoint}\`
- **发布方**：\`${item.publisher}\`
- **能力标签**：${item.capabilities.map((c) => `\`${c}\``).join("、")}

## 许可证

采用 \`${item.license}\` 许可证。
`,
    en: `# ${item.displayName}

English | [简体中文](README.zh-CN.md) | [Installation Guide](INSTALL.md)

${item.summary}

## Capabilities and Metadata

- **Extension point**: \`${item.backendBinding.extensionPoint}\`
- **Publisher**: \`${item.publisher}\`
- **Capabilities**: ${item.capabilities.map((c) => `\`${c}\``).join(", ")}

## License

Licensed under \`${item.license}\`.
`,
  };
}

function buildDefaultInstallLocales(item: StaticCatalogPluginManifest): LocalizedPluginMarkdown {
  if (item.category === "ui_theme") {
    return {
      zhCn: `# ${item.displayName} 安装与启用

[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)

## 在插件市场中启用

1. 打开**插件市场**并进入 **${item.displayName}** 详情页。
2. 点击右上角开关即可为当前账号启用该主题；关闭开关可随时无损回退至系统默认外观。

## 作用域与安全边界

- **基础明暗模式**：\`${item.themePayload.baseAppearance}\`
- **对比度摘要**：${item.themePayload.contrastSummary}
- **执行隔离档位**：\`execution: "data"\`，纯 CSS 语义变量覆盖，全角色免管理员审批。
`,
      en: `# ${item.displayName} Installation

English | [简体中文](INSTALL.zh-CN.md) | [Plugin Overview](README.md)

## Enabling from the Plugin Market

1. Open **Plugin Market** and navigate to **${item.displayName}**.
2. Toggle the switch in the header to apply the theme to your account; toggle it off at any time to restore the default appearance.

## Scope and security

- **Base appearance**: \`${item.themePayload.baseAppearance}\`
- **Contrast summary**: ${item.themePayload.contrastSummary}
- **Execution profile**: \`execution: "data"\`, pure CSS semantic token overrides requiring no administrator approval.
`,
    };
  }

  if (item.category === "workbench_preset") {
    return {
      zhCn: `# ${item.displayName} 安装与启用

[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)

## 在插件市场中启用

1. 打开**插件市场**并进入 **${item.displayName}** 详情页。
2. 开启右上角开关即可将预设写入个人工作台偏好，随时可关闭恢复默认配置。

## 作用域与安全边界

- **执行隔离档位**：\`execution: "data"\`，纯配置映射，不注入前端脚本。
- **账号隔离**：仅影响当前登录账号，不改动项目其他成员的工作台设置。
`,
      en: `# ${item.displayName} Installation

English | [简体中文](INSTALL.zh-CN.md) | [Plugin Overview](README.md)

## Enabling from the Plugin Market

1. Open **Plugin Market** and navigate to **${item.displayName}**.
2. Toggle the switch in the header to write this preset to your personal workbench preferences, or toggle it off to restore defaults.

## Scope and security

- **Execution profile**: \`execution: "data"\`, pure configuration mapping with no frontend scripts.
- **Per-account isolation**: Applies only to your signed-in account without changing teammates' workbench settings.
`,
    };
  }

  const cliBlockZh = item.backendBinding.cliInstallCommand
    ? `\n## 宿主机安装与登记命令\n\n\`\`\`bash\n${item.backendBinding.cliInstallCommand}\n\`\`\`\n`
    : "";
  const cliBlockEn = item.backendBinding.cliInstallCommand
    ? `\n## Host Installation and Registration\n\n\`\`\`bash\n${item.backendBinding.cliInstallCommand}\n\`\`\`\n`
    : "";
  const allowlistZh = item.backendBinding.allowlistSettingHint
    ? `- **私网与出网白名单**：直连内网地址需由超级管理员预先在 \`${item.backendBinding.allowlistSettingHint}\` 中显式放行。`
    : "- **网络隔离**：运行于断网沙箱或受控容器环境，禁止任意未授权公网出站。";
  const allowlistEn = item.backendBinding.allowlistSettingHint
    ? `- **Private host allowlist**: Direct internal endpoints must be explicitly permitted by a super admin in \`${item.backendBinding.allowlistSettingHint}\`.`
    : "- **Network isolation**: Runs in a network-isolated sandbox or controlled container without unauthorized outbound internet access.";

  return {
    zhCn: `# ${item.displayName} 安装与部署

[English](INSTALL.md) | 简体中文 | [插件介绍](README.zh-CN.md)
${cliBlockZh}
## 准入与网络边界

- **扩展点类型**：\`${item.backendBinding.extensionPoint}\`
${allowlistZh}

## 角色协作流程

1. **超级管理员**：在「部署与启动」完成容器部署或 HTTP 直连登记、凭据托管与实例启用。
2. **项目管理员**：实例启用后，在项目设置、模型市场或训练队列中按需选用该插件能力。
3. **项目成员**：在日常标注、预标注或通知订阅中直接使用已授权能力，无需接触底层主机凭据。
`,
    en: `# ${item.displayName} Installation

English | [简体中文](INSTALL.zh-CN.md) | [Plugin Overview](README.md)
${cliBlockEn}
## Access and Network Boundaries

- **Extension point**: \`${item.backendBinding.extensionPoint}\`
${allowlistEn}

## Role Workflow

1. **Super admin**: Deploy the container or register the direct HTTP endpoint, manage credentials, and enable the instance under **Deploy & Start**.
2. **Project admin**: Once enabled, bind and use this plugin's capabilities in project settings, Model Market, or training queues.
3. **Project member**: Use authorized preannotation, labeling, or notification features directly without accessing host credentials.
`,
  };
}

function deriveNormalizedSource(sourceUrl: string, version: string): string {
  const treeMatch = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/tree\/([^/]+)\/(.+?)\/?$/.exec(
    sourceUrl,
  );
  if (treeMatch) {
    return `github:${treeMatch[1]}/${treeMatch[3]}@${treeMatch[2]}`;
  }
  const ghMatch = /^https?:\/\/github\.com\/(.+?)\/?$/.exec(sourceUrl);
  if (ghMatch) {
    const slug = ghMatch[1].replace(/\.git$/, "");
    return slug.includes("@") ? `github:${slug}` : `github:${slug}@v${version}`;
  }
  return sourceUrl;
}

export function resolveCatalogPluginInspection(
  item: StaticCatalogPluginManifest,
): PluginPackageInspection {
  const isFrontendData = item.category === "ui_theme" || item.category === "workbench_preset";
  const isBuiltinFormat =
    item.category === "format_adapter" && Boolean(item.backendBinding.builtinFormat);
  const isBuiltinNotif =
    item.category === "notification_channel" &&
    Boolean(item.backendBinding.builtinOrgChannel || item.backendBinding.builtinPersonalChannel);
  const execution: PluginExecutionProfile = isFrontendData
    ? "data"
    : isBuiltinFormat || isBuiltinNotif
      ? "builtin"
      : item.category === "format_adapter"
        ? "stdio"
        : "container";

  const isManualCustom =
    item.category !== "ui_theme" &&
    item.category !== "workbench_preset" &&
    Boolean(item.isPlatformCustomCatalog) &&
    item.customCatalogSourceType === "manual";
  const formatId = isBuiltinFormat
    ? (item.backendBinding.matchPluginIds[0] ?? item.catalogId)
    : item.catalogId;
  const repoSlug = item.installedFromUrl
    ? item.installedFromUrl.replace(/^https?:\/\/github\.com\//, "").split("@")[0]
    : `yoao-labs/${item.catalogId}`;
  const sourceUrl = isBuiltinFormat
    ? `builtin://format-adapter/${formatId}`
    : isBuiltinNotif
      ? `builtin://notification-channel/${item.backendBinding.matchPluginIds[0] ?? item.catalogId}`
      : isManualCustom
        ? (item.homepage ?? `manual://${item.catalogId}`)
        : (item.remoteSourceUrl ??
          item.installedFromUrl ??
          `https://github.com/${repoSlug}@v${item.version}`);
  const normalizedSource = isBuiltinFormat
    ? `builtin:format_adapter/${formatId}@v${item.version}`
    : isBuiltinNotif
      ? `builtin:notification_channel/${item.backendBinding.matchPluginIds[0] ?? item.catalogId}@v${item.version}`
      : isManualCustom
        ? `manual:${item.catalogId}@v${item.version}`
        : item.remoteSourceUrl
          ? deriveNormalizedSource(item.remoteSourceUrl, item.version)
          : `github:${repoSlug}@v${item.version}`;
  const contentHash =
    item.customContentHash ??
    deterministicHash(`${item.catalogId}:${item.version}:${item.publisher}`);
  const commitSha = item.remoteCommitSha
    ? item.remoteCommitSha.slice(0, 12)
    : isBuiltinFormat || isBuiltinNotif
      ? "in-process"
      : contentHash.slice(0, 12);
  const builtinDocs = BUILTIN_PLUGIN_DOCS[item.catalogId];
  const builtinFormatReadme: LocalizedPluginMarkdown | null = isBuiltinFormat
    ? {
        zhCn: `# ${item.displayName}（\`${formatId}\`）

${item.summary}

## 运行方式

- **执行模型**：进程内内置（\`builtin\`），随 YOAO 平台同步加载，无需部署外部容器或配置访问凭据。
- **支持能力**：${item.capabilities.join("、") || "数据格式转换"}。
- **治理控制**：超级管理员可按需停用未受平台能力依赖的内置格式；停用后该格式将从项目导入向导、预测导入与导出格式列表中隐藏，已落库历史标注保持完整可读，随时可重新启用。
${
  item.backendBinding.disableBlockerReason
    ? `\n## 依赖保护\n\n- **不可停用**：${item.backendBinding.disableBlockerReason}\n- **声明依赖方**：${(item.backendBinding.requiredBy ?? []).map((dep) => `\`${dep}\``).join("、")}\n`
    : ""
}`,
        en: `# ${item.displayName} (\`${formatId}\`)

${item.summary}

## Runtime

- **Execution**: In-process built-in format adapter (\`builtin\`) bundled with YOAO. No external container deployment or shared token is required.
- **Capabilities**: ${item.capabilities.join(", ") || "Format conversion"}.
${
  item.backendBinding.requiredBy && item.backendBinding.requiredBy.length > 0
    ? `\n## Dependency Protection\n\n- **Required by**: ${item.backendBinding.requiredBy.map((dep) => `\`${dep}\``).join(", ")}\n- This format cannot be disabled while platform capabilities depend on it.\n`
    : ""
}`,
      }
    : null;
  const readmeLocales: LocalizedPluginMarkdown =
    item.customReadmeLocales ??
    buildLocalizedMarkdown({
      fallback: item.customReadmeMarkdown,
      fallbackLocale: inferFallbackDocLocale(item.remoteFiles, "README"),
    }) ??
    builtinFormatReadme ??
    builtinDocs?.readme ??
    buildDefaultReadmeLocales(item);
  const installLocales: LocalizedPluginMarkdown = isBuiltinFormat
    ? {}
    : (item.customInstallLocales ??
      (!item.remoteCommitSha && !item.installedFromUrl
        ? (builtinDocs?.install ?? buildDefaultInstallLocales(item))
        : {}));
  const readmeMarkdown = readmeLocales.zhCn ?? readmeLocales.en ?? "";

  const payloadFile: DetectedPluginFile =
    item.category === "ui_theme"
      ? {
          path: "tokens.json",
          roleLabel: "声明式色板载荷",
          required: true,
          status: "valid",
          sizeBytes: 1280,
          detail: `全部令牌均属 --sc-* 白名单，${item.themePayload.contrastSummary}`,
        }
      : item.category === "workbench_preset"
        ? {
            path: `presets/${item.catalogId.replace(/^preset-/, "")}.json`,
            roleLabel: "快捷键映射载荷",
            required: true,
            status: "valid",
            sizeBytes: 940,
            detail: "键位动作均属受控工作台动作集，未覆盖 Escape / Tab 逃生键",
          }
        : isBuiltinFormat
          ? {
              path: `builtin/formats/${formatId}.json`,
              roleLabel: "内置格式描述符",
              required: true,
              status: "valid",
              sizeBytes: 760,
              detail: "平台进程内统一 FormatDescriptor 注册表声明，零外部网络出站",
            }
          : isBuiltinNotif
            ? {
                path: `builtin/notifications/${item.backendBinding.matchPluginIds[0] ?? item.catalogId}.json`,
                roleLabel: "内置通知驱动声明",
                required: true,
                status: "valid",
                sizeBytes: 820,
                detail: "平台内置通知驱动，凭据经 Fernet 加密托管，无需部署独立容器",
              }
            : execution === "stdio"
              ? {
                  path: "schema/stdio-contract.json",
                  roleLabel: "stdio 流式协议契约",
                  required: true,
                  status: "valid",
                  sizeBytes: 1480,
                  detail: "符合 yoao-format-adapter/stdio-v1 断网受限子进程协议，零外部网络出站",
                }
              : execution === "container"
                ? {
                    path: "assets.lock.json",
                    roleLabel: "受控模型资产锁",
                    required: true,
                    status: "valid",
                    sizeBytes: 2460,
                    detail: "已锁定预训练权重 SHA-256 摘要与允许拉取的内部源清单",
                  }
                : {
                    path: "schema/endpoint-contract.json",
                    roleLabel: "窄协议端点契约",
                    required: true,
                    status: "valid",
                    sizeBytes: 1820,
                    detail: "符合纯值对象 HTTP 契约，不携带数据库 Session 或平台高权限凭据",
                  };

  const manifestObj = isFrontendData
    ? {
        manifest_schema: "yoao-extension-manifest/v1",
        plugin_id: item.catalogId,
        display_name: item.displayName,
        version: item.version,
        publisher: item.publisher,
        license: item.license,
        yoao_compatibility: ">=0.26.0",
        execution: "data",
        scope: "personal",
        contributes:
          item.category === "ui_theme"
            ? {
                themes: [
                  {
                    id: item.catalogId,
                    base_appearance: item.themePayload.baseAppearance,
                    path: payloadFile.path,
                  },
                ],
              }
            : {
                workbench_presets: [
                  {
                    id: item.catalogId,
                    path: payloadFile.path,
                  },
                ],
              },
      }
    : isBuiltinFormat
      ? {
          manifest_schema: "yoao-format-adapter/builtin",
          format_id: formatId,
          display_name: item.displayName,
          version: item.version,
          publisher: item.publisher,
          license: item.license,
          source_tier: "builtin",
          extension_point: "format_adapter",
          execution: "builtin",
          media_types: item.backendBinding.mediaTypes ?? [],
          capabilities: item.capabilities,
          required_by: item.backendBinding.requiredBy ?? [],
          can_disable: item.backendBinding.canDisable ?? true,
        }
      : {
          manifest_schema: "yoao-extension-manifest/v1",
          plugin_id: item.backendBinding.matchPluginIds[0] ?? item.catalogId,
          display_name: item.displayName,
          version: item.version,
          publisher: item.publisher,
          license: item.license,
          yoao_compatibility: ">=0.26.0",
          extension_point: item.backendBinding.extensionPoint,
          execution,
          artifact: execution === "container" ? `ghcr.io/${repoSlug}@sha256:${contentHash}` : null,
          capabilities: item.capabilities,
        };

  const rawManifestJson = item.customRawManifestJson ?? JSON.stringify(manifestObj, null, 2);

  const encoder = new TextEncoder();
  const offlineDocFiles: DetectedPluginFile[] = [
    ...(readmeLocales.zhCn
      ? [
          {
            path: "README.zh-CN.md",
            roleLabel: "中文介绍文档",
            required: false,
            status: "valid" as const,
            sizeBytes: encoder.encode(readmeLocales.zhCn).length,
            detail: "UTF-8 Markdown，已剥离原始 HTML 标签用于详情页安全渲染",
          },
        ]
      : []),
    ...(readmeLocales.en
      ? [
          {
            path: "README.md",
            roleLabel: "英文介绍文档",
            required: false,
            status: "valid" as const,
            sizeBytes: encoder.encode(readmeLocales.en).length,
            detail: "UTF-8 Markdown，已剥离原始 HTML 标签用于详情页安全渲染",
          },
        ]
      : []),
    ...(installLocales.zhCn
      ? [
          {
            path: "INSTALL.zh-CN.md",
            roleLabel: "中文安装文档",
            required: false,
            status: "valid" as const,
            sizeBytes: encoder.encode(installLocales.zhCn).length,
            detail: "UTF-8 Markdown，独立安装与配置说明",
          },
        ]
      : []),
    ...(installLocales.en
      ? [
          {
            path: "INSTALL.md",
            roleLabel: "英文安装文档",
            required: false,
            status: "valid" as const,
            sizeBytes: encoder.encode(installLocales.en).length,
            detail: "UTF-8 Markdown，独立安装与配置说明",
          },
        ]
      : []),
  ];

  const files: DetectedPluginFile[] =
    item.remoteFiles && item.remoteFiles.length > 0
      ? [...item.remoteFiles]
      : [
          {
            path: "manifest.json",
            roleLabel: "扩展主清单",
            required: true,
            status: "valid",
            sizeBytes: rawManifestJson.length,
            detail: isBuiltinFormat
              ? `符合 yoao-format-adapter/builtin，执行档位 ${execution}`
              : `符合 yoao-extension-manifest/v1，执行档位 ${execution}`,
          },
          ...offlineDocFiles,
          {
            path: "LICENSE",
            roleLabel: "许可证声明",
            required: false,
            status: "valid",
            sizeBytes: 1092,
            detail: `SPDX 许可标识 ${item.license}`,
          },
          payloadFile,
        ];

  const grants = isFrontendData
    ? ["仅写入当前登录用户 ui_preferences 个人偏好分支，零代码执行，零网络出站"]
    : isBuiltinFormat
      ? [
          "在平台 API 与导出 Worker 进程内执行纯格式解析与渲染，无需外部容器或网络出站",
          "不持有独立访问令牌，通过平台内置格式治理状态表统一控制启用与停用",
        ]
      : isBuiltinNotif
        ? [
            "由平台内置驱动直接向对应厂商官方公网 HTTPS 接口发送脱敏通知消息，无需独立容器",
            "组织应用凭据与个人接收凭据均经 NOTIFICATION_CHANNEL_ENCRYPTION_KEY 加密存储",
          ]
        : execution === "stdio"
          ? [
              "按 yoao-format-adapter/stdio-v1 在受限子进程或沙箱内按需启动，无需部署容器或长期守护进程",
              "禁止外部网络出站，不持有数据库 Session 或访问令牌凭据",
            ]
          : execution === "container"
            ? [
                "需拉取固定 @sha256 OCI 容器镜像并在受控宿主机隔离运行",
                "需挂载声明的计算资源配额与审批通过的只读模型权重卷",
                "不授予平台数据库直接连接或长期用户鉴权 Token",
              ]
            : [
                "需向管理员白名单放行的独立服务端点发起受限窄协议 HTTP 调用",
                "共享 Bearer Token 由所属领域独立 Fernet 密钥加密托管",
              ];

  return {
    sourceUrl,
    normalizedSource,
    pinnedRef: `v${item.version}`,
    commitSha,
    contentHash,
    execution,
    needsApproval: !isFrontendData && !isBuiltinFormat && !isBuiltinNotif,
    approvalFingerprint:
      isFrontendData || isBuiltinFormat || isBuiltinNotif
        ? null
        : `ap1-${contentHash.slice(0, 16)}`,
    executionSummary: isFrontendData
      ? "纯声明数据扩展（execution: data），不运行任何脚本或进程，全角色免超管审批可直接启用。"
      : isBuiltinFormat
        ? "平台进程内内置格式适配器（execution: builtin），零部署即开即用；超级管理员可按需停用未受平台能力依赖的格式。"
        : isBuiltinNotif
          ? "平台内置通知渠道驱动（execution: builtin），零容器部署；超级管理员配置凭据或开启开关后成员即可自主绑定。"
          : execution === "stdio"
            ? "受限子进程格式插件（execution: stdio，yoao-format-adapter/stdio-v1），零 Docker 运行；官方格式可一键启用，第三方包须经管理员校验安装。"
            : `隔离服务扩展（execution: ${execution}），涉及受管进程或网络端点，须由超级管理员核验审批指纹后部署。`,
    grants,
    files,
    rawManifestJson,
    readmeMarkdown,
    readmeLocales,
    installLocales,
  };
}

export function resolveInitialUrlFromSlug(slugOrUrl: string): string {
  const trimmed = slugOrUrl.trim();
  if (!trimmed || trimmed === "1") {
    return URL_PLUGIN_QUICK_SAMPLES[0].url;
  }
  const matched = URL_PLUGIN_QUICK_SAMPLES.find((sample) => sample.slug === trimmed);
  return matched ? matched.url : trimmed;
}
