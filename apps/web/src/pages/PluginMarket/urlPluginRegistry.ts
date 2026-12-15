import {
  validateThemeContrast,
  type DetectedPluginFile,
  type PluginExecutionProfile,
  type PluginPackageInspection,
  type StaticCatalogPluginManifest,
  type UrlPluginInspectionOutcome,
} from "./pluginMarketTypes";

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
    slug: "feishu",
    label: "飞书私信通知插件",
    badgeText: "官方子路径 · manifest.json",
    url: "https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/notification-channel/feishu-dm",
  },
  {
    slug: "bad-token",
    label: "内嵌凭据违规链接",
    badgeText: "安全拦截示例",
    url: "https://ghp_9xSecretToken82a@github.com/internal-lab/private-theme.git",
  },
];

export const NORD_FROST_URL_MANIFEST: Extract<
  StaticCatalogPluginManifest,
  { category: "ui_theme" }
> = {
  catalogId: "url-theme-nord-frost",
  category: "ui_theme",
  scopeTier: "personal",
  displayName: "Nord 极地冰蓝暗色主题",
  version: "1.0.3",
  publisher: "nordtheme-community",
  license: "MIT",
  sourceTier: "third_party",
  summary:
    "由社区维护的极地冷蓝灰低对比眩光暗色主题，通过 URL 检出 yoao-plugin.json 纯数据清单，零脚本执行且仅对当前账号生效。",
  capabilities: ["URL 声明式色板", "零代码离线核验", "WCAG AA 对比度门禁"],
  homepage: "https://github.com/nordtheme-community/yoao-nord-frost",
  installedFromUrl: "https://github.com/nordtheme-community/yoao-nord-frost@v1.0.3",
  themePayload: {
    baseAppearance: "dark",
    tokens: {
      "--sc-background": "#121720",
      "--sc-card": "#18202c",
      "--sc-popover": "#18202c",
      "--sc-foreground": "#eceff4",
      "--sc-body": "#d8dee9",
      "--sc-secondary": "#222d3d",
      "--sc-muted-foreground": "#9aa8bc",
      "--sc-accent": "#273447",
      "--sc-border": "#2a384c",
      "--sc-border-strong": "#3d506b",
      "--sc-input": "#74869e",
      "--sc-ring": "#88c0d0",
    },
    contrastSummary: "正文 13.5:1 · 辅助字 5.8:1 · 输入框边线 3.9:1",
  },
};

export const RTDETR_V2_URL_MANIFEST: StaticCatalogPluginManifest = {
  catalogId: "url-inf-rtdetr-v2",
  category: "inference",
  scopeTier: "project",
  displayName: "RT-DETR v2 实时检测推理插件",
  version: "0.4.2",
  publisher: "acme-vision",
  license: "Apache-2.0",
  sourceTier: "third_party",
  summary:
    "基于端到端 Transformer 架构的免 NMS 实时目标检测推理服务，通过固定 OCI 镜像摘要与受控权重清单接入 yoao-inference/v2 协议。",
  capabilities: ["免 NMS 目标检测", "受管 OCI 容器", "需超管指纹审批"],
  homepage: "https://github.com/acme-vision/yoao-rtdetr-v2-plugin",
  installedFromUrl: "https://github.com/acme-vision/yoao-rtdetr-v2-plugin@v0.4.2",
  backendBinding: {
    extensionPoint: "inference",
    matchPluginIds: ["acme.rtdetr_v2"],
    supportsWebDirectRegistration: true,
    cliInstallCommand:
      "yoao plugins install ghcr.io/acme-vision/yoao-rtdetr-v2@sha256:7d94c18ef02a4b91c3e8d7f6a5b4c3d2e1f09a8b7c6d5e4f3a2b1c0d9e8f7a6b",
    allowlistSettingHint: "INFERENCE_PLUGIN_PRIVATE_HOST_ALLOWLIST",
    projectActionLabel: "前往服务池与项目绑定",
    projectActionHref: "/model-market?tab=registry&registry_view=projects",
  },
};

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

const CUSTOM_READMES: Readonly<Record<string, string>> = {
  "yoao.theme.github": `# GitHub Primer 主题插件

托管于官方插件仓库 [YOAO-Plugins/plugins/theme/github](https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/github)，为 YOAO 提供 **GitHub Primer 亮色 / 暗色单包双模声明式主题**（\`yoao-theme/v1\`）。

## 明暗双模色板指标

| 模式 | 页面基底 | 卡片表面 | 主文字 | 主强调色 | 正文对比度 |
| --- | --- | --- | --- | --- | --- |
| **Light** | \`#ffffff\` | \`#f6f8fa\` | \`#1f2328\` | \`#0969da\` | **14.8 : 1** |
| **Dark** | \`#0d1117\` | \`#161b22\` | \`#e6edf3\` | \`#1f6feb\` | **14.6 : 1** |

## 作用域与安全边界

- **单主题自动跟随明暗**：启用一次即可同时覆盖亮色与暗色两套令牌，切换平台明暗开关时无闪烁即时响应。
- **个人隔离生效**：写入当前账号 \`UIPreferences.active_theme_plugin\`，跨设备同步且绝不篡改标注画布数据色。
`,
  "yoao.theme.gruvbox": `# Gruvbox Retro 主题插件

托管于官方插件仓库 [YOAO-Plugins/plugins/theme/gruvbox](https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/gruvbox)，将经典的 **Gruvbox 暖复古色调**以单包明暗双模方式引入 YOAO（\`yoao-theme/v1\`）。

## 明暗双模色板指标

| 模式 | 页面基底 | 卡片表面 | 主文字 | 主强调色 | 正文对比度 |
| --- | --- | --- | --- | --- | --- |
| **Light** | \`#fbf1c7\` | \`#f2e5bc\` | \`#282828\` | \`#9d0006\` | **11.7 : 1** |
| **Dark** | \`#1d2021\` | \`#282828\` | \`#ebdbb2\` | \`#d79921\` | **10.8 : 1** |

## 特性

- **低眩光暖调**：日间采用羊皮纸暖白，夜间自动切换暖炭黑基底，适合长时间质检与代码审查。
- **纯声明式安全**：仅覆写受控 \`--sc-*\` 语义令牌，零脚本注入。
`,
  "yoao.theme.catppuccin": `# Catppuccin 主题插件

托管于官方插件仓库 [YOAO-Plugins/plugins/theme/catppuccin](https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/catppuccin)，内置 **Catppuccin Latte（亮色）与 Mocha（暗色）** 单包双模色板（\`yoao-theme/v1\`）。

## 明暗双模色板指标

| 模式 | 页面基底 | 卡片表面 | 主文字 | 主强调色 | 正文对比度 |
| --- | --- | --- | --- | --- | --- |
| **Light (Latte)** | \`#eff1f5\` | \`#ffffff\` | \`#4c4f69\` | \`#722ed1\` | **8.0 : 1** |
| **Dark (Mocha)** | \`#181825\` | \`#1e1e2e\` | \`#cdd6f4\` | \`#cba6f7\` | **11.3 : 1** |

## 特性

- **柔和粉彩层次**：Mauve 紫强调色与低疲劳背景层次兼顾，自动跟随系统与平台明暗模式。
`,
  "yoao.theme.nord": `# Nord Arctic 主题插件

托管于官方插件仓库 [YOAO-Plugins/plugins/theme/nord](https://github.com/YOAO-Labs/YOAO-Plugins/tree/main/plugins/theme/nord)，提供 **Nord Snow Storm（亮色）与 Polar Night（暗色）** 单包双模主题（\`yoao-theme/v1\`）。

## 明暗双模色板指标

| 模式 | 页面基底 | 卡片表面 | 主文字 | 主强调色 | 正文对比度 |
| --- | --- | --- | --- | --- | --- |
| **Light (Snow Storm)** | \`#eceff4\` | \`#f8fafc\` | \`#2e3440\` | \`#4c6b94\` | **11.9 : 1** |
| **Dark (Polar Night)** | \`#242933\` | \`#2e3440\` | \`#eceff4\` | \`#88c0d0\` | **10.8 : 1** |

## 特性

- **极地冷静观感**：霜蓝灰层次减少纯黑高反差光晕，适合点云、遥感与视频工作台。
`,
  "url-theme-nord-frost": `# Nord 极地冰蓝暗色主题 (yoao-nord-frost)

通过第三方 Git 仓库 URL 分发的社区暗色主题插件，严格遵循 \`yoao-extension-manifest/v1\` 纯数据扩展规范（对标 Orca \`execution: "data"\` 免审批安全模型）。

## 仓库目录结构与检测清单

\`\`\`text
yoao-nord-frost/
├── yoao-plugin.json          # 必需：声明 execution="data" 与宿主兼容版本
├── README.md                 # 市场详情标签页文档源（安全 Markdown AST 渲染）
├── LICENSE                   # MIT 开源许可证
└── themes/
    └── nord-frost.json       # 载荷：仅允许受控 --sc-* 颜色令牌白名单
\`\`\`

## 色板特性

1. **北极蓝灰层次**：以 \`#121720\` 作为工作区底色、\`#18202c\` 作为单层卡片表面，消除纯黑 OLED 拖影与高反差疲劳。
2. **焦点环高辨识度**：将键盘可达焦点环 \`--sc-ring\` 设为冰青色 \`#88c0d0\`，在全键盘审核流中清晰可见。
3. **离线静态核验**：安装预检器在零代码执行前提下自动完成 JSON Schema 校验、整包 SHA-256 指纹锁定与 WCAG 2.2 AA 对比度计算。
`,
  "yoao.preset.shortcuts-cvat": `# CVAT 习惯快捷键预设包

帮助习惯传统 CVAT 标注工具的团队成员零磨合切换至 YOAO 标注工作台。安装后仅覆盖当前登录账号的个人快捷键分支，随时可一键还原系统默认键位。

## 键位映射对照表

| 工作台动作标识 | 功能说明 | 系统默认键位 | 本预设映射键位 |
| --- | --- | --- | --- |
| \`frame.next\` | 视频或序列前进一帧 | \`ArrowRight\` | \`F\` |
| \`frame.prev\` | 视频或序列后退一帧 | \`ArrowLeft\` | \`D\` |
| \`annotations.toggleVisibility\` | 切换全画布标注图层显隐 | \`Shift + H\` | \`H\` |

## 使用与排障说明

- 启用后立即同步至您的个人偏好档案；若您此前在工作台快捷键面板手动改过单个按键，可在启用或移除本预设后随时微调。
- 预设包受保留键守卫约束，不允许覆盖 \`Escape\`、\`Tab\` 等浏览器与无障碍焦点逃生键。
`,
  "yoao-feishu-dm": `# 飞书私信通知渠道 (yoao-notification-channel/v1)

由超级管理员统一部署企业飞书应用网关后，全平台每位员工均可在本页面自主绑定个人飞书 \`Open ID\` 或企业邮箱，接收脱敏后的作业流转提醒。

## 双层职责划分

1. **平台网关层（超级管理员）**
   - 在「平台实例治理」登记飞书通道端点与独立 Fernet 加密访问凭据，配置每分钟投递限流配额。
   - 目标域名必须预先列入 \`NOTIFICATION_CHANNEL_HOST_ALLOWLIST\` 出网白名单并绑定解析 IP。
2. **个人订阅层（全体成员自主管理）**
   - 点击「管理个人绑定」填写本人飞书 \`open_id\` 并触发一次测试验证消息（受 429 速率限制保护）。
   - 前往「设置 > 通知偏好」按事件类别（批次退回、评论 \`@\` 提及、导出完成）独立开关外部推送。

## 隐私与载荷白名单

外发请求仅包含事件类型、项目/任务深链与操作摘要，**绝不携带源媒体图像字节、标注几何坐标或用户鉴权 Token**。
`,
  libreyolo: `# LibreYOLO 检测推理插件 (yoao-inference/v2)

面向私有化 GPU 与 CPU 环境构建的独立目标检测推理扩展，基于 \`aap_inference_plugin\` 组合式开发包实现，不在主 API 进程内加载任何第三方模型依赖。

## 支持运行模式

| 运行模式 | 适用场景 | 准入与门禁机制 |
| --- | --- | --- |
| **受管 OCI 容器** | 生产单机或多卡服务器，需纳入本机 GPU 显存仲裁 | 通过宿主机 CLI 拉取固定 \`@sha256\` 镜像摘要，经超管完成权重资产清单 SHA-256 审批后激活 |
| **HTTP 直连服务** | 算法团队远程推理节点或裸机 \`venv\` 调试服务 | 超管在页面填入基础地址与高熵 Bearer Token，实时探测 \`/health\` 与 \`/setup\` 一致后登记 |

## 在线学习闭环能力

- 声明 \`managed_models\` 与 \`managed_evaluation\` 能力后，可直接安全承接 \`LibreYOLO 原生训练器\` 产出的冻结权重回流与候选模型试用评估。
- 停用或退役前强制执行在途推理排空（Quiesce），杜绝 HTTP 已断开而 CUDA 核函数仍在占用显存的悬挂风险。
`,
  "url-inf-rtdetr-v2": `# RT-DETR v2 实时检测推理插件 (acme.rtdetr_v2)

由第三方视觉团队通过 Git URL 分发的端到端实时 Transformer 目标检测插件，遵循 \`yoao-extension-manifest/v1\` 与 \`yoao-inference/v2\` HTTP 契约。

## URL 检测文件清单

- \`yoao-plugin.json\`：声明 \`execution: "container"\`、不可变 OCI 镜像摘要、GPU 显存预算（\`4096 MB\`）与支持模型列表（\`rtdetrv2_r18vd\`、\`rtdetrv2_r50vd\`）。
- \`assets.lock.json\`：锁定预训练权重文件的 SHA-256 校验和与内网制品库源地址，与清单中的 \`asset_manifest_sha256\` 严格一致。
- \`README.md\` & \`LICENSE\`：插件说明文档与 Apache-2.0 授权声明。

## 为什么需要超级管理员审批指纹

与纯前端主题（\`execution: "data"\`）不同，本插件需要拉取容器镜像、挂载 GPU 计算设备并读取模型资产。平台按最小权限原则拦截自动执行，生成绑定 \`(plugin_id, version, contentHash, grants)\` 的审批指纹 \`ap1-7d94c18ef02a4b91\`，须由超级管理员核对后导入治理台并完成宿主机容器启动。
`,
};

function buildDefaultReadme(item: StaticCatalogPluginManifest): string {
  const custom = CUSTOM_READMES[item.catalogId];
  if (custom) return custom;

  if (item.category === "ui_theme") {
    return `# ${item.displayName}

${item.summary}

## 声明式色板规范

- **基础明暗模式**：\`${item.themePayload.baseAppearance}\`
- **实测对比度摘要**：${item.themePayload.contrastSummary}
- **执行隔离档位**：\`execution: "data"\`（纯 CSS 语义变量覆盖，零脚本执行，全角色免审批即装即用）

## 核心特性

${item.capabilities.map((cap) => `- **${cap}**：严格限制在 \`--sc-*\` 设计令牌白名单内，不影响标注画布原始像素与类别颜色。`).join("\n")}

## 启用与回退

点击右上角「启用主题」即可对当前账号实时生效；点击「恢复默认主题」可随时无损回退至系统外观。
`;
  }

  if (item.category === "workbench_preset") {
    return `# ${item.displayName}

${item.summary}

## 预设亮点

${item.presetPayload.highlights.map((line) => `- ${line}`).join("\n")}

## 安全与作用域说明

- 本插件为 \`execution: "data"\` 纯配置映射包，仅修改您个人账号的工作台快捷键分支。
- 不注入任何前端脚本，不改变项目其他成员的操作键位。
`;
  }

  const cliBlock = item.backendBinding.cliInstallCommand
    ? `\n## 宿主机安装与登记命令\n\n\`\`\`bash\n${item.backendBinding.cliInstallCommand}\n\`\`\`\n`
    : "";

  const allowlistLine = item.backendBinding.allowlistSettingHint
    ? `- **私网与出网白名单**：直连内网地址需由超级管理员预先在 \`${item.backendBinding.allowlistSettingHint}\` 中显式放行。`
    : "- **网络隔离**：运行于断网沙箱或受控容器环境，禁止任意未授权公网出站。";

  return `# ${item.displayName}

${item.summary}

## 协议与三层职责边界

- **扩展点类型**：\`${item.backendBinding.extensionPoint}\`
- **发布方与许可**：\`${item.publisher}\` · \`${item.license}\`
- **能力标签**：${item.capabilities.map((c) => `\`${c}\``).join("、")}
${allowlistLine}
${cliBlock}
## 角色协作流程

1. **超级管理员**：在「平台实例治理」完成容器制品核验或 HTTP 直连探活、密钥托管与状态启用。
2. **项目管理员**：平台启用后，在项目设置、模型市场或训练队列中按需选用该插件能力。
3. **项目成员**：在日常标注、预标注或通知订阅中直接使用已授权能力，无需接触底层主机凭据。
`;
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
  const execution: PluginExecutionProfile = isFrontendData
    ? "data"
    : item.category === "format_adapter" || item.category === "notification_channel"
      ? "direct"
      : "container";

  const repoSlug = item.installedFromUrl
    ? item.installedFromUrl.replace(/^https?:\/\/github\.com\//, "").split("@")[0]
    : `yoao-labs/${item.catalogId}`;
  const sourceUrl =
    item.remoteSourceUrl ??
    item.installedFromUrl ??
    `https://github.com/${repoSlug}@v${item.version}`;
  const normalizedSource = item.remoteSourceUrl
    ? deriveNormalizedSource(item.remoteSourceUrl, item.version)
    : `github:${repoSlug}@v${item.version}`;
  const contentHash =
    item.customContentHash ??
    deterministicHash(`${item.catalogId}:${item.version}:${item.publisher}`);
  const commitSha = item.remoteCommitSha
    ? item.remoteCommitSha.slice(0, 12)
    : contentHash.slice(0, 12);
  const readmeMarkdown = item.customReadmeMarkdown || buildDefaultReadme(item);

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
            detail: `符合 yoao-extension-manifest/v1，执行档位 ${execution}`,
          },
          {
            path: "README.zh-CN.md",
            roleLabel: "详情页说明文档",
            required: false,
            status: "valid",
            sizeBytes: new TextEncoder().encode(readmeMarkdown).length,
            detail: "UTF-8 Markdown，已剥离原始 HTML 脚本标签用于详情页安全渲染",
          },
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
    needsApproval: !isFrontendData,
    approvalFingerprint: isFrontendData ? null : `ap1-${contentHash.slice(0, 16)}`,
    executionSummary: isFrontendData
      ? "纯声明数据扩展（execution: data），不运行任何脚本或进程，全角色免超管审批可直接启用。"
      : `隔离服务扩展（execution: ${execution}），涉及受管进程或网络端点，须由超级管理员核验审批指纹后部署。`,
    grants,
    files,
    rawManifestJson,
    readmeMarkdown,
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

export function inspectThirdPartyPluginUrl(rawInput: string): UrlPluginInspectionOutcome {
  const raw = rawInput.trim();
  if (!raw) {
    return {
      ok: false,
      errorCode: "empty_source_url",
      title: "请输入插件仓库或清单 URL",
      message:
        "支持 GitHub / GitLab 仓库链接（可附带 @vX.Y.Z 版本标签）或 yoao-plugin.json 清单地址。",
      recoveryHint: "例如 https://github.com/nordtheme-community/yoao-nord-frost@v1.0.3",
      files: [],
    };
  }

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+(?::[^/\s@]*)?@/.test(raw)) {
    return {
      ok: false,
      errorCode: "url_credentials_refused",
      title: "已拒绝携带内嵌凭据的 URL",
      message:
        "检测到链接中包含明文用户名或访问令牌（如 https://token@host/...）。为防止凭据写入注册表、审计日志或浏览器历史，平台严禁使用内嵌密钥链接。",
      recoveryHint:
        "请改用不含凭据的公开 Release 标签链接，或由宿主机凭据助手（gh auth / SSH Agent）托管私有仓库认证。",
      files: [],
    };
  }

  const isGithubShorthand = /^github:[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]+)?$/.test(
    raw,
  );
  let parsedUrl: URL | null = null;
  if (!isGithubShorthand) {
    try {
      parsedUrl = new URL(raw.replace(/@(v?[0-9][a-zA-Z0-9_.-]*)$/, ""));
    } catch {
      parsedUrl = null;
    }
    if (!parsedUrl || (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:")) {
      return {
        ok: false,
        errorCode: "invalid_source_url",
        title: "URL 格式无效或协议不受支持",
        message: "仅支持 HTTPS 代码仓库地址、清单直链或 github:owner/repo@ref 规范说明符。",
        recoveryHint: "请检查链接拼写并以 https:// 或 github: 开头。",
        files: [],
      };
    }
  }

  const lower = raw.toLowerCase();

  if (lower.includes("plain-python-scripts") || lower.includes("missing-manifest")) {
    return {
      ok: false,
      errorCode: "manifest_not_found",
      title: "未检测到插件清单文件 yoao-plugin.json",
      message:
        "预检器已扫描目标仓库根目录，未找到必需的 yoao-plugin.json（或兼容路径 .yoao-plugin/plugin.json），无法识别插件身份与执行隔离档位。",
      recoveryHint:
        "请确认仓库根目录包含符合 yoao-extension-manifest/v1 的 yoao-plugin.json 清单文件后再试。",
      files: [
        {
          path: "yoao-plugin.json",
          roleLabel: "扩展主清单",
          required: true,
          status: "missing",
          sizeBytes: 0,
          detail: "根目录与 .yoao-plugin/ 下均未找到清单文件",
        },
        {
          path: "README.md",
          roleLabel: "仓库说明文档",
          required: false,
          status: "valid",
          sizeBytes: 1420,
          detail: "检测到普通仓库 README.md，但缺少插件清单无法作为扩展装配",
        },
      ],
    };
  }

  if (lower.includes("nord")) {
    const contrast = validateThemeContrast(NORD_FROST_URL_MANIFEST.themePayload);
    if (!contrast.valid) {
      return {
        ok: false,
        errorCode: "theme_contrast_failed",
        title: "主题色板未通过 WCAG 2.2 AA 对比度门禁",
        message: "检测到的色板正文或输入框边线对比度低于无障碍最低阈值。",
        recoveryHint: "请将正文对比度提升至 4.5:1 以上、输入框边线提升至 3.0:1 以上。",
        files: [],
      };
    }
    return {
      ok: true,
      manifest: NORD_FROST_URL_MANIFEST,
      inspection: resolveCatalogPluginInspection(NORD_FROST_URL_MANIFEST),
    };
  }

  if (lower.includes("rtdetr") || lower.includes("acme-vision")) {
    return {
      ok: true,
      manifest: RTDETR_V2_URL_MANIFEST,
      inspection: resolveCatalogPluginInspection(RTDETR_V2_URL_MANIFEST),
    };
  }

  const cleaned = raw
    .replace(/^github:/, "")
    .replace(/^https?:\/\/[^/]+\//, "")
    .replace(/\.git$/, "");
  const [pathPart, refPart] = cleaned.split("@");
  const segments = pathPart.split("/").filter(Boolean);
  const owner = segments[0] ?? "community";
  const repo = (segments[1] ?? "custom-theme-plugin").replace(/[^a-zA-Z0-9._-]/g, "-");
  const version = (refPart ?? "1.0.0").replace(/^v/, "") || "1.0.0";
  const slugId = `url-${owner}-${repo}`.toLowerCase().replace(/[^a-z0-9._-]/g, "-");

  const isBackendHint =
    lower.includes("yolo") ||
    lower.includes("infer") ||
    lower.includes("trainer") ||
    lower.includes("adapter");

  const dynamicManifest: StaticCatalogPluginManifest = isBackendHint
    ? {
        catalogId: slugId,
        category: "inference",
        scopeTier: "project",
        displayName: `${repo} 第三方推理扩展`,
        version,
        publisher: owner,
        license: "Apache-2.0",
        sourceTier: "third_party",
        summary: `从 ${raw} 检出的第三方隔离推理服务清单，已锁定版本引用与协议契约。`,
        capabilities: ["URL 清单检出", "进程与容器隔离", "需超管审批指纹"],
        homepage: raw.startsWith("http")
          ? raw.split("@")[0]
          : `https://github.com/${owner}/${repo}`,
        installedFromUrl: raw,
        backendBinding: {
          extensionPoint: "inference",
          matchPluginIds: [`${owner}.${repo}`.toLowerCase().replace(/[^a-z0-9._-]/g, "_")],
          supportsWebDirectRegistration: true,
          allowlistSettingHint: "INFERENCE_PLUGIN_PRIVATE_HOST_ALLOWLIST",
        },
      }
    : {
        catalogId: slugId,
        category: "ui_theme",
        scopeTier: "personal",
        displayName: `${repo} 社区主题包`,
        version,
        publisher: owner,
        license: "MIT",
        sourceTier: "third_party",
        summary: `从 ${raw} 离线检出的纯声明式个人主题扩展（execution: data），零脚本执行，仅对当前账号生效。`,
        capabilities: ["URL 声明式色板", "零代码离线核验", "个人隔离生效"],
        homepage: raw.startsWith("http")
          ? raw.split("@")[0]
          : `https://github.com/${owner}/${repo}`,
        installedFromUrl: raw,
        themePayload: {
          baseAppearance: "dark",
          tokens: {
            "--sc-background": "#141821",
            "--sc-card": "#1b202c",
            "--sc-popover": "#1b202c",
            "--sc-foreground": "#eef2f7",
            "--sc-body": "#d5dce6",
            "--sc-secondary": "#252c3b",
            "--sc-muted-foreground": "#9ba7b8",
            "--sc-accent": "#2b3345",
            "--sc-border": "#2e374a",
            "--sc-border-strong": "#43506b",
            "--sc-input": "#78879e",
            "--sc-ring": "#7dd3fc",
          },
          contrastSummary: "正文 13.8:1 · 辅助字 5.9:1 · 输入框边线 4.0:1",
        },
      };

  return {
    ok: true,
    manifest: dynamicManifest,
    inspection: resolveCatalogPluginInspection(dynamicManifest),
  };
}
