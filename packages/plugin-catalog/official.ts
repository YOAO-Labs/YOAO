export const official = {
  themeGithub: {
    catalogId: "yoao.theme.github",
    category: "ui_theme",
    scopeTier: "personal",
    displayName: "GitHub",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "托管于 YOAO-Plugins 的 GitHub Primer 明暗双色官方主题，自动跟随平台明暗切换，保留高清晰度界面层次与零画布色干扰。",
    capabilities: ["明暗双色自适应", "GitHub Primer", "WCAG 2.2 AA"],
  },
  themeGruvbox: {
    catalogId: "yoao.theme.gruvbox",
    category: "ui_theme",
    scopeTier: "personal",
    displayName: "Gruvbox",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "托管于 YOAO-Plugins 的经典 Gruvbox 暖复古双模主题，日间暖羊皮纸抗眩光、夜间暖炭黑低蓝光，自动跟随明暗切换。",
    capabilities: ["明暗双色自适应", "Gruvbox 暖复古", "WCAG 2.2 AA"],
  },
  themeCatppuccin: {
    catalogId: "yoao.theme.catppuccin",
    category: "ui_theme",
    scopeTier: "personal",
    displayName: "Catppuccin",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "托管于 YOAO-Plugins 的 Catppuccin Latte（亮色）与 Mocha（暗色）双模柔和粉彩主题，兼顾现代质感与柔和视觉节奏。",
    capabilities: ["明暗双色自适应", "Latte / Mocha", "WCAG 2.2 AA"],
  },
  themeNord: {
    catalogId: "yoao.theme.nord",
    category: "ui_theme",
    scopeTier: "personal",
    displayName: "Nord",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "托管于 YOAO-Plugins 的极地蓝灰 Nord Snow Storm（亮色）与 Polar Night（暗色）双模主题，适合高密度点云与视频质检。",
    capabilities: ["明暗双色自适应", "Nord 极地蓝灰", "WCAG 2.2 AA"],
  },
  presetShortcutsCvat: {
    catalogId: "yoao.preset.shortcuts-cvat",
    category: "workbench_preset",
    scopeTier: "personal",
    displayName: "CVAT 快捷键",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "一键将标注工作台的前后帧步进与隐藏标注层快捷键映射为传统 CVAT 标注员肌肉记忆键位，仅修改本人偏好且随时可一键还原。",
    capabilities: ["个人快捷键映射", "跨设备偏好同步", "支持一键还原默认"],
  },
  feishuDm: {
    catalogId: "yoao-feishu-dm",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "飞书私信",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "平台内置飞书企业自建应用私信驱动，无需部署独立容器；超级管理员填写 App ID 与 App Secret 并启用后，成员绑定个人 open_id 即可接收任务与作业卡片消息。",
    capabilities: ["组织内置驱动", "无需容器部署", "测试消息核验", "按事件独立开关"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["feishu_dm", "yoao-feishu-dm"],
    },
  },
  dingtalkDm: {
    catalogId: "yoao-dingtalk-dm",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "钉钉企业通知",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "平台内置钉钉企业内部应用机器人驱动，无需部署独立容器；超级管理员填写 AppKey、AppSecret 与 RobotCode 后，成员绑定钉钉员工 UserId 即可接收任务与评审卡片私信。",
    capabilities: ["组织内置驱动", "无需容器部署", "测试消息核验", "按事件独立开关"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["dingtalk_dm", "yoao-dingtalk-dm"],
    },
  },
  wecomDm: {
    catalogId: "yoao-wecom-dm",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "企业微信应用通知（支持个人微信）",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "平台内置企业微信自建应用通知驱动，无需部署独立容器；填写 CorpID、AgentId 与 Secret 后即可发送卡片消息，开启企业微信「微信插件」后成员可直接在个人微信查收。",
    capabilities: ["组织内置驱动", "支持个人微信接收", "测试消息核验", "按事件独立开关"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["wecom_dm", "yoao-wecom-dm"],
    },
  },
  personalFeishuWebhook: {
    catalogId: "yoao-personal-feishu-webhook",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "飞书机器人 Webhook（个人免部署）",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "纯个人零部署通道：粘贴你自己的飞书群自定义机器人 Webhook 地址与签名密钥即可接收提醒，无需运行任何独立容器。",
    capabilities: ["个人免部署", "仅公网 HTTPS", "支持签名校验", "即填即用"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["personal_feishu_webhook"],
    },
  },
  personalDingtalkWebhook: {
    catalogId: "yoao-personal-dingtalk-webhook",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "钉钉机器人 Webhook（个人免部署）",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "纯个人零部署通道：粘贴个人钉钉群自定义机器人 Webhook 与 SEC 加签密钥即可接收通知卡片，无需企业开发者权限。",
    capabilities: ["个人免部署", "仅公网 HTTPS", "支持 SEC 加签", "即填即用"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["personal_dingtalk_webhook"],
    },
  },
  personalWecomWebhook: {
    catalogId: "yoao-personal-wecom-webhook",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "企业微信群机器人（个人免部署）",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "纯个人零部署通道：粘贴企业微信群机器人 Webhook 地址即可推送 Markdown 提醒，无需企业微信后台或独立容器。",
    capabilities: ["个人免部署", "仅公网 HTTPS", "Markdown 提醒", "即填即用"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["personal_wecom_webhook"],
    },
  },
  personalWxpusher: {
    catalogId: "yoao-personal-wxpusher",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "微信推送 · WxPusher（个人免部署）",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "纯个人微信合规接收通道：通过 WxPusher 微信服务号将提醒直达个人微信，无需企业微信、无需部署任何容器。",
    capabilities: ["个人免部署", "直达个人微信", "仅公网 HTTPS", "合规服务号"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["personal_wxpusher"],
    },
  },
  personalServerchan: {
    catalogId: "yoao-personal-serverchan",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "微信推送 · Server酱（个人免部署）",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "纯个人微信零部署通道：仅需填写一个 Server酱 SendKey 即可把 YOAO 提醒推送到个人微信，最快 30 秒完成配置。",
    capabilities: ["个人免部署", "直达个人微信", "仅需 SendKey", "即填即用"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["personal_serverchan"],
    },
  },
  personalBark: {
    catalogId: "yoao-personal-bark",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "Bark iOS 推送（个人免部署）",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "面向 iPhone / iPad 的原生 APNs 推送通道：默认直连官方 api.day.app，也支持个人自建公网 HTTPS Bark 服务。",
    capabilities: ["个人免部署", "iOS 原生推送", "仅公网 HTTPS", "支持自建公网服务"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["personal_bark"],
    },
  },
  personalSlackWebhook: {
    catalogId: "yoao-personal-slack-webhook",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "Slack Incoming Webhook（个人免部署）",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "纯个人零部署通道：绑定你的 Slack Incoming Webhook URL 即可向指定 Slack 频道或个人频道发送 Block Kit 提醒。",
    capabilities: ["个人免部署", "仅公网 HTTPS", "Block Kit 卡片", "即填即用"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["personal_slack_webhook"],
    },
  },
  personalGenericWebhook: {
    catalogId: "yoao-personal-generic-webhook",
    category: "notification_channel",
    scopeTier: "personal",
    displayName: "自定义 HTTPS Webhook（个人免部署）",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "向任意公网 HTTPS 端点发送带 HMAC-SHA256 签名的标准 JSON 通知，兼容 ntfy、Gotify 及个人中继服务。",
    capabilities: ["个人免部署", "HMAC-SHA256 验签", "仅公网 HTTPS", "零容器"],
    backendBinding: {
      extensionPoint: "notification_channel",
      matchPluginIds: ["personal_generic_webhook"],
    },
  },
  formatLabelmeJson: {
    catalogId: "yoao.format.labelme-json",
    category: "format_adapter",
    scopeTier: "project",
    displayName: "LabelMe JSON",
    version: "3.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "官方 LabelMe JSON 格式插件（yoao-format-adapter/stdio-v1），零 Docker 一键启用，支持超过 32 MiB 归档流式导入导出、矩形框与多边形离线预检，以及导出时按需内嵌原图。",
    capabilities: ["图像矩形与多边形", "流式导入导出 (>32 MiB)", "零 Docker 一键启用"],
    backendBinding: {
      extensionPoint: "format_adapter",
      matchPluginIds: ["labelme-json", "yoao.format.labelme-json"],
    },
  },
  libreyolo: {
    catalogId: "libreyolo",
    category: "inference",
    scopeTier: "project",
    displayName: "LibreYOLO",
    version: "1.6.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "基于原生 LibreYOLO（YOLOv9 t/s/m/c）的目标检测推理插件，不依赖 Ultralytics，支持受控训练权重回流与 GPU 生命周期仲裁。",
    capabilities: ["图像目标检测", "受控模型回流", "受控样本评估", "MIT 许可"],
    backendBinding: {
      extensionPoint: "inference",
      matchPluginIds: ["libreyolo", "yoao.libreyolo"],
    },
  },
  ultralyticsYolo: {
    catalogId: "ultralytics-yolo",
    category: "inference",
    scopeTier: "project",
    displayName: "Ultralytics YOLO",
    version: "2.1.0",
    publisher: "YOAO Official",
    license: "AGPL-3.0-only",
    sourceTier: "official",
    summary:
      "基于 Ultralytics YOLO 的多任务推理插件，覆盖目标检测、实例分割、姿态估计、旋转框（OBB）、开放词汇检测分割、视觉示例交互与视频跟踪。",
    capabilities: ["检测 / 分割 / 姿态 / OBB", "开放词汇与视觉示例", "受控模型回流"],
    backendBinding: {
      extensionPoint: "inference",
      matchPluginIds: [
        "ultralytics-yolo",
        "yoao.ultralytics-yolo",
        "yoao-ultralytics-yolo-plugin",
        "yolo",
        "yolo-backend",
        "ultralytics-inference",
        "yoao-yolo-plugin",
      ],
    },
  },
  rapidocr: {
    catalogId: "rapidocr",
    category: "inference",
    scopeTier: "project",
    displayName: "RapidOCR",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "Apache-2.0",
    sourceTier: "official",
    summary:
      "基于 RapidOCR（ONNX）的轻量 OCR 推理插件，支持票据与场景图像的文本检测、文本识别与端到端识别。",
    capabilities: ["文本检测", "文本识别", "端到端 OCR", "CPU / ONNX 轻量运行"],
    backendBinding: {
      extensionPoint: "inference",
      matchPluginIds: ["rapidocr", "yoao.rapidocr"],
    },
  },
  onnxtools: {
    catalogId: "onnxtools",
    category: "inference",
    scopeTier: "project",
    displayName: "ONNX Tools",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "基于 ONNX Tools 的两阶段车辆属性推理插件，支持道路场景车辆检测与车型、车身颜色属性联合分类。",
    capabilities: ["两阶段车辆检测", "车型与颜色属性分类", "ONNX Runtime 加速"],
    backendBinding: {
      extensionPoint: "inference",
      matchPluginIds: ["onnxtools", "yoao.onnxtools"],
    },
  },
  groundedSam2: {
    catalogId: "grounded-sam2",
    category: "inference",
    scopeTier: "project",
    displayName: "Grounded-SAM2",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "Apache-2.0",
    sourceTier: "official",
    summary:
      "结合 GroundingDINO 与 SAM 2.1 的开放词汇目标检测、点/框交互式图像分割与长视频掩码跟踪推理插件。",
    capabilities: ["开放词汇检测", "交互式掩码分割", "视频目标跟踪"],
    backendBinding: {
      extensionPoint: "inference",
      matchPluginIds: ["grounded-sam2", "yoao.grounded-sam2"],
    },
  },
  sam3: {
    catalogId: "sam3",
    category: "inference",
    scopeTier: "project",
    displayName: "SAM 3",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary: "基于 SAM 3 与 SAM 3.1 的文本提示检测分割、交互式掩码精修及视频时序跟踪推理插件。",
    capabilities: ["文本提示分割", "交互式分割", "视频时序跟踪"],
    backendBinding: {
      extensionPoint: "inference",
      matchPluginIds: ["sam3", "yoao.sam3"],
    },
  },
  trainerUltralyticsYolo: {
    catalogId: "yoao.trainer.ultralytics-yolo",
    category: "trainer",
    scopeTier: "project",
    displayName: "Ultralytics YOLO 训练器",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "AGPL-3.0-only",
    sourceTier: "official",
    summary:
      "基于 yoao-trainer/v1 协议的断网沙箱训练器，支持 YOLOv8 / YOLO11 / YOLO26 检测与实例分割训练及离线 CPU 增强预览。",
    capabilities: ["断网容器隔离训练", "CPU 增强预览", "受控权重导出"],
    backendBinding: {
      extensionPoint: "trainer",
      matchPluginIds: [
        "yoao.trainer.ultralytics-yolo",
        "yoao.trainer.ultralytics",
        "ultralytics-trainer",
      ],
    },
  },
  trainerLibreyolo: {
    catalogId: "yoao.trainer.libreyolo",
    category: "trainer",
    scopeTier: "project",
    displayName: "LibreYOLO 训练器",
    version: "1.0.0",
    publisher: "YOAO Official",
    license: "MIT",
    sourceTier: "official",
    summary:
      "MIT 许可、无 Ultralytics 依赖的 LibreYOLO9 目标检测训练器插件，训练权重经试跑核验后可直接回流至 LibreYOLO 推理插件。",
    capabilities: ["MIT 许可无传染", "容器 / 本地隔离进程", "训练到推理闭环"],
    backendBinding: {
      extensionPoint: "trainer",
      matchPluginIds: ["yoao.trainer.libreyolo", "libreyolo-trainer"],
    },
  },
} as const;

type Bundled = {
  catalogId: string;
  category: string;
  backendBinding?: { matchPluginIds: readonly string[] };
};
type Cached = {
  catalog_id: string;
  category: string;
  match_plugin_ids?: readonly string[];
};

export function mergeCatalog<B extends Bundled, C extends Cached, T>(
  bundled: readonly B[],
  cached: readonly C[],
  local: (entry: B) => T,
  remote: (entry: C, baseline?: B) => T,
): T[] {
  if (!cached.length) return bundled.map(local);
  const byId = new Map(cached.map((item) => [item.catalog_id, item]));
  const consumed = new Set<string>();
  const merged = bundled.map((item) => {
    let match = byId.get(item.catalogId);
    const ids = item.backendBinding?.matchPluginIds;
    if (!match && ids && item.category !== "notification_channel") {
      match = cached.find(
        (candidate) =>
          !consumed.has(candidate.catalog_id) &&
          candidate.category === item.category &&
          (ids.includes(candidate.catalog_id) ||
            candidate.match_plugin_ids?.includes(item.catalogId)),
      );
    }
    if (!match) return local(item);
    consumed.add(match.catalog_id);
    return remote(match, item);
  });
  for (const item of cached) if (!consumed.has(item.catalog_id)) merged.push(remote(item));
  return merged;
}
