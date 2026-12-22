import type {
  RuntimeBaselineGroup,
  RuntimeBaselineItem,
  SystemSettingKey,
  SystemSettingMetadata,
  SystemSettingsResponse,
} from "@/api/settings";

export type EditableSettingGroup =
  | "auth"
  | "mail"
  | "imports"
  | "imaging"
  | "video"
  | "ai"
  | "audit";

export type AdvancedSettingsTabKey = EditableSettingGroup | "allowlists" | "ml_ops" | "runtime";

export type SettingInputKind = "boolean" | "integer" | "bytes" | "string";
export type DraftValue = string | boolean;
export type Drafts = Partial<Record<SystemSettingKey, DraftValue>>;

export interface SettingDefinition {
  key: SystemSettingKey;
  envVar: string;
  group: EditableSettingGroup;
  label: string;
  description: string;
  onStateLabel?: string;
  fallbackDefault: DraftValue;
  input: SettingInputKind;
  fallbackUnit?: string;
  fallbackEffect: string;
  placeholder?: string;
}

export interface AdvancedTabMeta {
  key: AdvancedSettingsTabKey;
  label: string;
  description: string;
  editable: boolean;
}

export const ADVANCED_TABS: readonly AdvancedTabMeta[] = [
  {
    key: "auth",
    label: "账号与安全",
    description: "管理自助注册、邀请有效期、登录令牌时长、在线判定与人机验证阈值。",
    editable: true,
  },
  {
    key: "mail",
    label: "邮件与通知",
    description: "配置邀请和重置链接域名、SMTP 发信服务及通知渠道地址验证限流。",
    editable: true,
  },
  {
    key: "imports",
    label: "数据导入与格式",
    description: "控制连接器导入的文件数、字节预算、同步建任务分支阈值及平台内置数据格式启停。",
    editable: true,
  },
  {
    key: "imaging",
    label: "图像与瓦片",
    description: "调整超大图金字塔自动生成、失败冷却、签名链接有效期与回收宽限期。",
    editable: true,
  },
  {
    key: "video",
    label: "视频与跟踪",
    description: "调整视频邻块预热、派生缓存保留期、分段编辑锁超时与跟踪任务软超时。",
    editable: true,
  },
  {
    key: "ai",
    label: "AI 预标与训练",
    description: "控制逐帧预标帧数/分段/目标框上限、模型探活超时与训练心跳失联判定。",
    editable: true,
  },
  {
    key: "audit",
    label: "审计与事件",
    description: "管理在线审计日志保留月数与任务工时事件的异步写入策略。",
    editable: true,
  },
  {
    key: "allowlists",
    label: "出网白名单",
    description: "管理存储连接器及四类插件扩展点的私网主机、明文 HTTP 白名单与密钥就绪状态。",
    editable: false,
  },
  {
    key: "ml_ops",
    label: "模型运维",
    description: "管理本机 Compose 托管推理服务的认证凭据初始化与容器维护作业。",
    editable: false,
  },
  {
    key: "runtime",
    label: "部署基线",
    description:
      "查看所有部署锁定参数（GPU 仲裁、多实例路由、底图切块与队列配置），仅支持通过环境变量调整。",
    editable: false,
  },
];

export const EDITABLE_GROUPS = ADVANCED_TABS.filter(
  (tab): tab is AdvancedTabMeta & { key: EditableSettingGroup } => tab.editable,
);

export const RUNTIME_BASELINE_GROUP_META: Record<
  RuntimeBaselineGroup,
  { label: string; description: string }
> = {
  core: {
    label: "核心服务与执行链路",
    description: "版本、运行环境模式及图像/视频后台执行模式。",
  },
  security: {
    label: "加密与防护密钥就绪",
    description: "仅展示关键凭据与人机验证密钥是否已配置，不回显密钥内容。",
  },
  gpu_routing: {
    label: "GPU 仲裁与多实例路由",
    description: "控制显存准入仲裁、多后端实例健康摘除与并发租约周期。",
  },
  inference_training: {
    label: "推理与训练调度",
    description: "同步推理超时基线、预标 Celery 队列与训练执行器容量。",
  },
  video: {
    label: "视频底层布局与跟踪窗口",
    description: "涉及落盘对象切块与平台级最大跨帧跟踪窗口的固定常量。",
  },
  imaging_masks: {
    label: "图像金字塔与 Mask 安全配额",
    description: "像素门槛、单图瓦片上限、原生栅格开关与压缩包安全防线。",
  },
  audit_workers: {
    label: "审计管道与后台心跳",
    description: "HTTP 审计异步策略、Worker 存活心跳与通知渠道巡检周期。",
  },
};

export const SETTING_DEFINITIONS: readonly SettingDefinition[] = [
  {
    key: "allow_open_registration",
    envVar: "ALLOW_OPEN_REGISTRATION",
    group: "auth",
    label: "开放自助注册",
    onStateLabel: "允许新用户自助注册为查看者（Viewer）",
    description: "开启后允许新用户通过注册页自助创建 Viewer 账号；关闭后仅支持邀请注册。",
    fallbackDefault: false,
    input: "boolean",
    fallbackEffect: "后续注册请求读取新的有效值；已登录会话不受影响。",
  },
  {
    key: "require_email_verification",
    envVar: "REQUIRE_EMAIL_VERIFICATION",
    group: "auth",
    label: "开放注册要求邮箱验证",
    onStateLabel: "新注册账号必须完成邮箱验证后才能登录",
    description: "开启后自助注册将发送验证邮件，验证通过前禁止登录。",
    fallbackDefault: false,
    input: "boolean",
    fallbackEffect: "立即影响后续开放注册与未验证账号的登录校验。",
  },
  {
    key: "access_token_expire_minutes",
    envVar: "ACCESS_TOKEN_EXPIRE_MINUTES",
    group: "auth",
    label: "登录令牌有效期",
    description: "控制新签发与刷新 JWT 访问令牌的持续时长（默认 1440 分钟即 24 小时）。",
    fallbackDefault: "1440",
    input: "integer",
    fallbackUnit: "分钟",
    fallbackEffect: "仅影响之后新签发或刷新的令牌，已签发令牌保持原过期时间。",
  },
  {
    key: "invitation_ttl_days",
    envVar: "INVITATION_TTL_DAYS",
    group: "auth",
    label: "邀请链接有效期",
    description: "新建注册邀请链接的有效天数，已创建的邀请不会重新计算到期时间。",
    fallbackDefault: "7",
    input: "integer",
    fallbackUnit: "天",
    fallbackEffect: "仅影响新创建的邀请。",
  },
  {
    key: "max_invitations_per_day",
    envVar: "MAX_INVITATIONS_PER_DAY",
    group: "auth",
    label: "每位管理员邀请上限",
    description: "按邀请人分别统计的滚动 24 小时发送上限，并非自然日或全平台总量。",
    fallbackDefault: "30",
    input: "integer",
    fallbackUnit: "次 / 24 小时",
    fallbackEffect: "下一次创建邀请时生效，跨进程配置缓存最多约 30 秒。",
  },
  {
    key: "offline_threshold_minutes",
    envVar: "OFFLINE_THRESHOLD_MINUTES",
    group: "auth",
    label: "用户离线判定时间",
    description: "仅控制成员列表的在线/离线状态展示，不会强制退出用户登录会话。",
    fallbackDefault: "5",
    input: "integer",
    fallbackUnit: "分钟",
    fallbackEffect: "下一轮在线状态扫描采用新值，扫描调度仍维持每 2 分钟执行。",
  },
  {
    key: "turnstile_enabled",
    envVar: "TURNSTILE_ENABLED",
    group: "auth",
    label: "启用 Turnstile 人机验证",
    onStateLabel: "在开放注册、找回密码及连续登录失败后启用人机验证",
    description: "开启前须确保部署环境已配置 TURNSTILE_SECRET_KEY，否则服务端会拒绝开启。",
    fallbackDefault: false,
    input: "boolean",
    fallbackEffect: "后续登录、找回密码和开放注册请求按新策略校验人机令牌。",
  },
  {
    key: "login_captcha_threshold",
    envVar: "LOGIN_CAPTCHA_THRESHOLD",
    group: "auth",
    label: "登录触发人机验证阈值",
    description: "同一来源 IP 连续密码错误达到该次数后，登录请求需要附带人机验证令牌。",
    fallbackDefault: "5",
    input: "integer",
    fallbackUnit: "次",
    fallbackEffect: "下一次登录校验时按有效值判断，跨进程缓存最多约 30 秒。",
  },
  {
    key: "login_failed_window_seconds",
    envVar: "LOGIN_FAILED_WINDOW_SECONDS",
    group: "auth",
    label: "登录失败计数窗口",
    description: "Redis 中按来源 IP 累计登录失败次数的滑动过期窗口（默认 3600 秒即 1 小时）。",
    fallbackDefault: "3600",
    input: "integer",
    fallbackUnit: "秒",
    fallbackEffect: "影响新产生的失败计数过期时间。",
  },
  {
    key: "frontend_base_url",
    envVar: "FRONTEND_BASE_URL",
    group: "mail",
    label: "前端基础访问地址",
    description: "用于拼接邀请注册、邮箱验证与密码重置邮件中的跳转链接。",
    fallbackDefault: "http://localhost:5173",
    input: "string",
    placeholder: "https://label.example.com",
    fallbackEffect: "仅影响之后新生成的邮件链接。",
  },
  {
    key: "notification_channel_verify_rate_limit_per_minute",
    envVar: "NOTIFICATION_CHANNEL_VERIFY_RATE_LIMIT_PER_MINUTE",
    group: "mail",
    label: "通知渠道地址验证限流",
    description: "单用户对单个外部通知渠道每分钟允许发起地址验证请求的最大次数。",
    fallbackDefault: "5",
    input: "integer",
    fallbackUnit: "次 / 分钟",
    fallbackEffect: "下一次地址验证请求立即按新限流值判定。",
  },
  {
    key: "dataset_import_max_files",
    envVar: "DATASET_IMPORT_MAX_FILES",
    group: "imports",
    label: "单次连接器导入文件数上限",
    description: "一次连接器导入允许枚举并冻结的最大来源文件数量预算。",
    fallbackDefault: "50000",
    input: "integer",
    fallbackUnit: "个文件",
    fallbackEffect: "新导入在 API 受理时固定快照；排队或重试任务保留原预算。",
  },
  {
    key: "dataset_import_max_total_bytes",
    envVar: "DATASET_IMPORT_MAX_TOTAL_BYTES",
    group: "imports",
    label: "单次连接器导入总量上限",
    description: "连接器枚举与文件复制的总字节预算；不改变浏览器单文件上传限制。",
    fallbackDefault: "200",
    input: "bytes",
    fallbackUnit: "GiB",
    fallbackEffect: "与文件数一起在受理时写入导入任务快照。",
  },
  {
    key: "task_create_sync_threshold",
    envVar: "TASK_CREATE_SYNC_THRESHOLD",
    group: "imports",
    label: "转后台建任务的数量阈值",
    description: "关联非空数据集时条目数超过该值即转为异步后台作业；设为 0 表示全部异步。",
    fallbackDefault: "2000",
    input: "integer",
    fallbackUnit: "条数据",
    fallbackEffect: "下一次关联数据集请求决定同步/异步分支。",
  },
  {
    key: "image_pyramid_auto_generate",
    envVar: "IMAGE_PYRAMID_AUTO_GENERATE",
    group: "imaging",
    label: "自动生成超大图金字塔",
    onStateLabel: "打开超大图发现金字塔缺失或过期时自动入队生成",
    description: "关闭时仍支持用户在任务内手动重试生成，不会在打开清单时自动排队。",
    fallbackDefault: false,
    input: "boolean",
    fallbackEffect: "后续超大图清单查询按新开关决定是否自动入队。",
  },
  {
    key: "image_pyramid_retry_cooldown_seconds",
    envVar: "IMAGE_PYRAMID_RETRY_COOLDOWN_SECONDS",
    group: "imaging",
    label: "金字塔失败重试冷却时间",
    description: "金字塔生成失败后需等待的最短冷却时间，防止高频重复触发构建；0 表示不冷却。",
    fallbackDefault: "300",
    input: "integer",
    fallbackUnit: "秒",
    fallbackEffect: "下一次重试请求与状态响应按新冷却时长计算。",
  },
  {
    key: "image_pyramid_url_expiry_seconds",
    envVar: "IMAGE_PYRAMID_URL_EXPIRY_SECONDS",
    group: "imaging",
    label: "瓦片签名链接有效期",
    description: "对象存储签发的金字塔缩略图与瓦片下载 URL 有效时长，受单次构建策略上限约束。",
    fallbackDefault: "900",
    input: "integer",
    fallbackUnit: "秒",
    fallbackEffect: "仅影响之后新签发的清单和瓦片 URL。",
  },
  {
    key: "image_pyramid_asset_url_batch_max",
    envVar: "IMAGE_PYRAMID_ASSET_URL_BATCH_MAX",
    group: "imaging",
    label: "单次批量签发瓦片 URL 上限",
    description: "工作台一次批量请求签发图像金字塔瓦片 URL 允许携带的最大条目数。",
    fallbackDefault: "128",
    input: "integer",
    fallbackUnit: "条",
    fallbackEffect: "下一次批量签发请求立即生效。",
  },
  {
    key: "image_pyramid_gc_grace_hours",
    envVar: "IMAGE_PYRAMID_GC_GRACE_HOURS",
    group: "imaging",
    label: "废弃金字塔回收宽限期",
    description: "失效或过期金字塔产物在被物理清理前保留的宽限小时数。",
    fallbackDefault: "24",
    input: "integer",
    fallbackUnit: "小时",
    fallbackEffect: "下一轮图像派生回收巡检采用新宽限时长。",
  },
  {
    key: "video_chunk_warmup_lookahead",
    envVar: "VIDEO_CHUNK_WARMUP_LOOKAHEAD",
    group: "video",
    label: "视频向后预热块数",
    description: "命中当前视频播放块后额外预解码的后续块数量；设为 0 关闭额外预热。",
    fallbackDefault: "1",
    input: "integer",
    fallbackUnit: "个块",
    fallbackEffect: "仅影响新的视频播放请求，不取消已排队的预热任务。",
  },
  {
    key: "video_frame_cache_ttl_days",
    envVar: "VIDEO_FRAME_CACHE_TTL_DAYS",
    group: "video",
    label: "视频单帧缓存保留天数",
    description: "派生视频单帧对象在对象存储中的过期保留天数，超期后由清理任务回收。",
    fallbackDefault: "14",
    input: "integer",
    fallbackUnit: "天",
    fallbackEffect: "下一轮视频派生回收与新缓存写入采用新保留天数。",
  },
  {
    key: "video_chunk_cache_ttl_days",
    envVar: "VIDEO_CHUNK_CACHE_TTL_DAYS",
    group: "video",
    label: "视频分块缓存保留天数",
    description: "派生视频分块（Chunk）缓存的保留天数，超期后由清理任务回收。",
    fallbackDefault: "30",
    input: "integer",
    fallbackUnit: "天",
    fallbackEffect: "下一轮视频派生回收与新缓存写入采用新保留天数。",
  },
  {
    key: "video_segment_lock_ttl_seconds",
    envVar: "VIDEO_SEGMENT_LOCK_TTL_SECONDS",
    group: "video",
    label: "视频分段编辑锁超时",
    description: "多人协同标注长视频时，单次领取分段或心跳续期持有的锁有效时长。",
    fallbackDefault: "300",
    input: "integer",
    fallbackUnit: "秒",
    fallbackEffect: "仅影响后续分段领取与心跳续期请求。",
  },
  {
    key: "tracker_soft_time_limit_seconds",
    envVar: "TRACKER_SOFT_TIME_LIMIT_SECONDS",
    group: "video",
    label: "视频跟踪任务软超时",
    description: "包含目标跟踪阶段的批量预标作业派发到 Celery 时的软超时上限。",
    fallbackDefault: "1800",
    input: "integer",
    fallbackUnit: "秒",
    fallbackEffect: "仅影响新提交的跟踪预标作业，运行中作业保持原限制。",
  },
  {
    key: "frame_preannotate_max_frames",
    envVar: "FRAME_PREANNOTATE_MAX_FRAMES",
    group: "ai",
    label: "逐帧预标单任务最大帧数",
    description: "单次逐帧视频预标作业在受理冻结时允许覆盖的最大帧数量。",
    fallbackDefault: "900",
    input: "integer",
    fallbackUnit: "帧",
    fallbackEffect: "新提交的逐帧预标受理时生效；已冻结或重试作业保留原范围。",
  },
  {
    key: "frame_preannotate_chunk_size",
    envVar: "FRAME_PREANNOTATE_CHUNK_SIZE",
    group: "ai",
    label: "逐帧预标分段大小",
    description: "编排逐帧视频预标任务时，拆分为每个并行子任务分段的帧数量。",
    fallbackDefault: "30",
    input: "integer",
    fallbackUnit: "帧",
    fallbackEffect: "仅影响之后新派发的逐帧预标作业切分。",
  },
  {
    key: "frame_preannotate_max_boxes_per_frame",
    envVar: "FRAME_PREANNOTATE_MAX_BOXES_PER_FRAME",
    group: "ai",
    label: "逐帧预标单帧最大框数",
    description: "单帧推理结果最多写入平台的目标检测框数量，防止高噪声输出膨胀存储。",
    fallbackDefault: "100",
    input: "integer",
    fallbackUnit: "个",
    fallbackEffect: "后续新启动的逐帧分段子任务读取新上限。",
  },
  {
    key: "frame_preannotate_segment_soft_time_limit_seconds",
    envVar: "FRAME_PREANNOTATE_SEGMENT_SOFT_TIME_LIMIT_SECONDS",
    group: "ai",
    label: "逐帧预标分段软超时",
    description: "单个逐帧预标分段子任务派发到 Worker 时的软时间限制。",
    fallbackDefault: "900",
    input: "integer",
    fallbackUnit: "秒",
    fallbackEffect: "仅影响之后新派发的逐帧预标分段任务。",
  },
  {
    key: "ml_health_timeout",
    envVar: "ML_HEALTH_TIMEOUT",
    group: "ai",
    label: "ML 服务健康检查超时",
    description: "模型服务手动探活、配置校验及托管认证检测的 HTTP 请求超时时长。",
    fallbackDefault: "10",
    input: "integer",
    fallbackUnit: "秒",
    fallbackEffect: "后续探活与配置校验请求采用新超时；进程启动期环境同步沿用部署默认。",
  },
  {
    key: "training_heartbeat_timeout_seconds",
    envVar: "TRAINING_HEARTBEAT_TIMEOUT_SECONDS",
    group: "ai",
    label: "训练执行器心跳超时",
    description: "训练执行器超过该时长未上报心跳即判定失联，并保留 GPU 租约待进程安全退出。",
    fallbackDefault: "60",
    input: "integer",
    fallbackUnit: "秒",
    fallbackEffect: "下一轮训练租约巡检立即采用新判定阈值。",
  },
  {
    key: "audit_retention_months",
    envVar: "AUDIT_RETENTION_MONTHS",
    group: "audit",
    label: "在线审计日志保留月数",
    description: "控制在线审计月度汇总可查询的最早月份以及定期分区归档清理的保留期限。",
    fallbackDefault: "12",
    input: "integer",
    fallbackUnit: "个月",
    fallbackEffect: "后续月度汇总查询与下一次审计分区归档任务按新月数执行。",
  },
  {
    key: "task_events_async",
    envVar: "TASK_EVENTS_ASYNC",
    group: "audit",
    label: "异步写入任务工时事件",
    onStateLabel: "优先经 Celery 队列异步写入工作台工时与状态事件",
    description: "开启可降低标注保存接口延迟；关闭或队列不可用时将在当前请求内同步入库。",
    fallbackDefault: true,
    input: "boolean",
    fallbackEffect: "后续事件上报请求按新开关选择异步队列或同步入库。",
  },
];

export const DEFAULT_METADATA: Record<SystemSettingKey, SystemSettingMetadata> = {
  allow_open_registration: {
    source: "deployment",
    deployment_default: false,
    updated_at: null,
    updated_by: null,
    value_type: "bool",
    unit: null,
    effect: "允许新用户自行注册为 Viewer。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
  require_email_verification: {
    source: "deployment",
    deployment_default: false,
    updated_at: null,
    updated_by: null,
    value_type: "bool",
    unit: null,
    effect: "开放注册的新账号是否必须先完成邮箱验证才能登录。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
  access_token_expire_minutes: {
    source: "deployment",
    deployment_default: 1440,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "分钟",
    effect: "新签发或刷新登录令牌的有效期；已签发旧令牌保持原过期时间。",
    min_value: 15,
    max_value: 43200,
    in_range: true,
  },
  invitation_ttl_days: {
    source: "deployment",
    deployment_default: 7,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "天",
    effect: "只影响新创建的邀请。",
    min_value: 1,
    max_value: 90,
    in_range: true,
  },
  max_invitations_per_day: {
    source: "deployment",
    deployment_default: 30,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "次/滚动 24 小时",
    effect: "下一次创建邀请时读取，跨进程缓存最多约 30 秒。",
    min_value: 1,
    max_value: 1000,
    in_range: true,
  },
  offline_threshold_minutes: {
    source: "deployment",
    deployment_default: 5,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "分钟",
    effect: "下一轮在线状态扫描采用新值，扫描调度仍保持原周期。",
    min_value: 2,
    max_value: 60,
    in_range: true,
  },
  turnstile_enabled: {
    source: "deployment",
    deployment_default: false,
    updated_at: null,
    updated_by: null,
    value_type: "bool",
    unit: null,
    effect: "在开放注册、找回密码及连续登录失败后启用 Turnstile 人机验证。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
  login_captcha_threshold: {
    source: "deployment",
    deployment_default: 5,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "次",
    effect: "同一来源 IP 连续登录失败达到该次数后要求通过人机验证。",
    min_value: 1,
    max_value: 100,
    in_range: true,
  },
  login_failed_window_seconds: {
    source: "deployment",
    deployment_default: 3600,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "秒",
    effect: "登录失败计数窗口；仅影响新写入的失败计数过期时间。",
    min_value: 60,
    max_value: 86400,
    in_range: true,
  },
  frontend_base_url: {
    source: "deployment",
    deployment_default: "http://localhost:5173",
    updated_at: null,
    updated_by: null,
    value_type: "str",
    unit: null,
    effect: "只影响之后生成的链接。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
  notification_channel_verify_rate_limit_per_minute: {
    source: "deployment",
    deployment_default: 5,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "次/分钟",
    effect: "单用户对单个通知渠道每分钟允许发起地址验证请求的最大次数。",
    min_value: 1,
    max_value: 60,
    in_range: true,
  },
  dataset_import_max_files: {
    source: "deployment",
    deployment_default: 50000,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "文件",
    effect: "后续新导入在 API 受理时读取；排队任务保留自己的快照。",
    min_value: 1,
    max_value: 50000,
    in_range: true,
  },
  dataset_import_max_total_bytes: {
    source: "deployment",
    deployment_default: 214748364800,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "bytes",
    effect: "与文件数一起在受理时读取并写入导入任务快照。",
    min_value: 1,
    max_value: 214748364800,
    in_range: true,
  },
  task_create_sync_threshold: {
    source: "deployment",
    deployment_default: 2000,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "条目",
    effect: "下一次关联请求决定分支，不改变已经排队的任务。",
    min_value: 0,
    max_value: 2000,
    in_range: true,
  },
  image_pyramid_auto_generate: {
    source: "deployment",
    deployment_default: false,
    updated_at: null,
    updated_by: null,
    value_type: "bool",
    unit: null,
    effect: "超大图清单发现金字塔缺失或过期时，自动入队后台生成瓦片金字塔。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
  image_pyramid_retry_cooldown_seconds: {
    source: "deployment",
    deployment_default: 300,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "秒",
    effect: "金字塔生成失败后允许再次触发重试前的冷却时长；0 表示不设冷却。",
    min_value: 0,
    max_value: 86400,
    in_range: true,
  },
  image_pyramid_url_expiry_seconds: {
    source: "deployment",
    deployment_default: 900,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "秒",
    effect: "图像金字塔清单与瓦片签名下载链接的有效期，同时受单次生成策略上限约束。",
    min_value: 60,
    max_value: 86400,
    in_range: true,
  },
  image_pyramid_asset_url_batch_max: {
    source: "deployment",
    deployment_default: 128,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "条",
    effect: "单次批量签发图像金字塔瓦片 URL 允许请求的瓦片数量上限。",
    min_value: 1,
    max_value: 512,
    in_range: true,
  },
  image_pyramid_gc_grace_hours: {
    source: "deployment",
    deployment_default: 24,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "小时",
    effect: "废弃或过期金字塔产物在回收任务物理删除前的保留宽限期。",
    min_value: 1,
    max_value: 720,
    in_range: true,
  },
  video_chunk_warmup_lookahead: {
    source: "deployment",
    deployment_default: 1,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "块",
    effect: "只影响新的视频请求，不取消已排队的预热。",
    min_value: 0,
    max_value: 1,
    in_range: true,
  },
  video_frame_cache_ttl_days: {
    source: "deployment",
    deployment_default: 14,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "天",
    effect: "视频单帧派生缓存的保留天数，超期后由定期回收任务清理。",
    min_value: 1,
    max_value: 365,
    in_range: true,
  },
  video_chunk_cache_ttl_days: {
    source: "deployment",
    deployment_default: 30,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "天",
    effect: "视频分块派生缓存的保留天数，超期后由定期回收任务清理。",
    min_value: 1,
    max_value: 365,
    in_range: true,
  },
  video_segment_lock_ttl_seconds: {
    source: "deployment",
    deployment_default: 300,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "秒",
    effect: "视频分段编辑锁每次领取或心跳续期的有效时长。",
    min_value: 30,
    max_value: 3600,
    in_range: true,
  },
  tracker_soft_time_limit_seconds: {
    source: "deployment",
    deployment_default: 1800,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "秒",
    effect: "新建视频跟踪批量预标任务派发时的软超时上限；运行中任务保持原限制。",
    min_value: 60,
    max_value: 14400,
    in_range: true,
  },
  frame_preannotate_max_frames: {
    source: "deployment",
    deployment_default: 900,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "帧",
    effect: "逐帧预标受理时允许覆盖的最大视频帧数；已冻结作业不受影响。",
    min_value: 1,
    max_value: 10000,
    in_range: true,
  },
  frame_preannotate_chunk_size: {
    source: "deployment",
    deployment_default: 30,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "帧",
    effect: "逐帧预标编排时每个子任务分段包含的帧数；仅影响新派发作业。",
    min_value: 1,
    max_value: 300,
    in_range: true,
  },
  frame_preannotate_max_boxes_per_frame: {
    source: "deployment",
    deployment_default: 100,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "个",
    effect: "逐帧预标单帧最多落库的检测目标框数量上限。",
    min_value: 1,
    max_value: 1000,
    in_range: true,
  },
  frame_preannotate_segment_soft_time_limit_seconds: {
    source: "deployment",
    deployment_default: 900,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "秒",
    effect: "逐帧预标单个分段子任务派发时的软超时时间。",
    min_value: 60,
    max_value: 7200,
    in_range: true,
  },
  ml_health_timeout: {
    source: "deployment",
    deployment_default: 10,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "秒",
    effect: "模型健康检查、模型配置校验与托管认证探活的 HTTP 超时。",
    min_value: 2,
    max_value: 120,
    in_range: true,
  },
  training_heartbeat_timeout_seconds: {
    source: "deployment",
    deployment_default: 60,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "秒",
    effect: "训练执行器超过该时长未上报心跳即判定失联。",
    min_value: 30,
    max_value: 600,
    in_range: true,
  },
  audit_retention_months: {
    source: "deployment",
    deployment_default: 12,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "个月",
    effect: "在线审计日志保留月数，控制月度汇总查询范围与定期分区归档清理边界。",
    min_value: 1,
    max_value: 120,
    in_range: true,
  },
  task_events_async: {
    source: "deployment",
    deployment_default: true,
    updated_at: null,
    updated_by: null,
    value_type: "bool",
    unit: null,
    effect: "任务工时事件优先异步入队写入；关闭后将在请求内直接同步写入数据库。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
  smtp_host: {
    source: "deployment",
    deployment_default: null,
    updated_at: null,
    updated_by: null,
    value_type: "str",
    unit: null,
    effect: "SMTP 服务器主机名。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
  smtp_port: {
    source: "deployment",
    deployment_default: null,
    updated_at: null,
    updated_by: null,
    value_type: "int",
    unit: "端口",
    effect: "SMTP 服务器端口。",
    min_value: 1,
    max_value: 65535,
    in_range: true,
  },
  smtp_user: {
    source: "deployment",
    deployment_default: null,
    updated_at: null,
    updated_by: null,
    value_type: "str",
    unit: null,
    effect: "SMTP 登录用户名。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
  smtp_password: {
    source: "deployment",
    deployment_default: false,
    updated_at: null,
    updated_by: null,
    value_type: "str",
    unit: null,
    effect: "SMTP 登录密码；只返回是否已设置。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
  smtp_from: {
    source: "deployment",
    deployment_default: null,
    updated_at: null,
    updated_by: null,
    value_type: "str",
    unit: null,
    effect: "SMTP 发件人地址。",
    min_value: null,
    max_value: null,
    in_range: true,
  },
};

export const SMTP_KEYS: readonly Extract<SystemSettingKey, `smtp_${string}`>[] = [
  "smtp_host",
  "smtp_port",
  "smtp_user",
  "smtp_password",
  "smtp_from",
];

const BYTES_PER_GIB = 1_073_741_824n;
const BYTES_PER_MIB = 1_048_576n;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

const numberFormatter = new Intl.NumberFormat("zh-CN");

export function formatDateTimeZh(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : dateFormatter.format(date);
}

export function formatEnvironmentLabel(env: string): string {
  if (env === "production") return "生产环境";
  if (env === "staging") return "预发布环境";
  if (env === "development") return "开发环境";
  return env;
}

export function integerString(value: unknown): string | null {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && Number.isInteger(value) && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return value.trim();
  return null;
}

export function bytesToGib(value: number | string | bigint): string {
  const bytes = integerString(value);
  if (bytes == null) throw new Error("字节数必须是非负整数");
  const integer = BigInt(bytes);
  const whole = integer / BYTES_PER_GIB;
  let remainder = integer % BYTES_PER_GIB;
  if (remainder === 0n) return whole.toString();

  let fraction = "";
  for (let i = 0; i < 30 && remainder !== 0n; i += 1) {
    remainder *= 10n;
    fraction += (remainder / BYTES_PER_GIB).toString();
    remainder %= BYTES_PER_GIB;
  }
  return `${whole.toString()}.${fraction.replace(/0+$/, "")}`;
}

export function gibToBytes(value: string): number {
  const normalized = value.trim();
  const match = /^(\d+)(?:\.(\d+))?$/.exec(normalized);
  if (!match) throw new Error("请输入非负数字（单位 GiB）");
  const whole = BigInt(match[1]);
  const fraction = match[2] ?? "";
  const scale = 10n ** BigInt(fraction.length);
  const numerator = (whole * scale + BigInt(fraction || "0")) * BYTES_PER_GIB;
  if (numerator % scale !== 0n) {
    throw new Error("小数位无法精确换算为整数字节");
  }
  const bytes = numerator / scale;
  if (bytes > MAX_SAFE_INTEGER_BIGINT) {
    throw new Error("数值超过浏览器可精确提交范围");
  }
  return Number(bytes);
}

export function formatBytesReadable(value: unknown): string {
  const raw = integerString(value);
  if (raw == null) return "—";
  const big = BigInt(raw);
  if (big >= BYTES_PER_GIB) {
    const gib = bytesToGib(big);
    return gib.length <= 8 ? `${gib} GiB` : `${Number(big) / Number(BYTES_PER_GIB)} GiB`;
  }
  if (big >= BYTES_PER_MIB) {
    const mib = Number(big) / Number(BYTES_PER_MIB);
    return `${Number.isInteger(mib) ? mib : mib.toFixed(1)} MiB`;
  }
  return `${numberFormatter.format(Number(big))} B`;
}

export function responseValue(data: SystemSettingsResponse, key: SystemSettingKey): unknown {
  return (data as unknown as Record<string, unknown>)[key];
}

export function settingMetadataForKey(
  data: SystemSettingsResponse,
  key: SystemSettingKey,
): SystemSettingMetadata {
  const fallback = DEFAULT_METADATA[key];
  const value = data.metadata?.[key];
  return {
    source: value?.source ?? fallback.source ?? "deployment",
    deployment_default: value?.deployment_default ?? fallback.deployment_default,
    updated_at: value?.updated_at ?? fallback.updated_at ?? null,
    updated_by: value?.updated_by ?? fallback.updated_by ?? null,
    value_type: value?.value_type ?? fallback.value_type,
    unit: value?.unit ?? fallback.unit,
    effect: value?.effect ?? fallback.effect,
    min_value: value?.min_value ?? fallback.min_value,
    max_value: value?.max_value ?? fallback.max_value,
    in_range: value?.in_range ?? fallback.in_range ?? true,
  };
}

export function formatRangeHint(
  definition: SettingDefinition,
  metadata: SystemSettingMetadata,
): string | null {
  if (definition.input === "boolean" || definition.input === "string") return null;
  if (metadata.min_value == null && metadata.max_value == null) return null;
  if (definition.input === "bytes") {
    const low = metadata.min_value != null ? formatBytesReadable(metadata.min_value) : null;
    const high = metadata.max_value != null ? formatBytesReadable(metadata.max_value) : null;
    if (low && high) return `可填范围 ${low}–${high}（以 GiB 输入并精确换算）`;
    if (high) return `上限 ${high}（以 GiB 输入）`;
    return `下限 ${low}（以 GiB 输入）`;
  }
  const unit = definition.fallbackUnit ?? metadata.unit;
  const suffix = unit ? ` ${unit}` : "";
  if (metadata.min_value != null && metadata.max_value != null) {
    return `可填范围 ${numberFormatter.format(metadata.min_value)}–${numberFormatter.format(metadata.max_value)}${suffix}`;
  }
  if (metadata.min_value != null) {
    return `不少于 ${numberFormatter.format(metadata.min_value)}${suffix}`;
  }
  return `不超过 ${numberFormatter.format(metadata.max_value!)}${suffix}`;
}

export function formatEffectiveValue(
  definition: SettingDefinition,
  value: unknown,
  metadata: SystemSettingMetadata,
): string {
  const actual = value ?? metadata.deployment_default;
  if (definition.input === "boolean") return actual === true ? "已启用" : "已关闭";
  if (definition.input === "bytes") return formatBytesReadable(actual);
  if (actual == null || actual === "") return "—";
  const unit = definition.fallbackUnit ?? metadata.unit;
  const formatted = typeof actual === "number" ? numberFormatter.format(actual) : String(actual);
  return unit ? `${formatted} ${unit}` : formatted;
}

export function formatDraftValue(
  definition: SettingDefinition,
  value: DraftValue | undefined,
): string {
  if (definition.input === "boolean") return value === true ? "已启用" : "已关闭";
  if (value == null || value === "") return "—";
  if (definition.input === "bytes") return `${String(value)} GiB`;
  const unit = definition.fallbackUnit;
  return unit ? `${String(value)} ${unit}` : String(value);
}

export function formatRuntimeBaselineValue(item: RuntimeBaselineItem): string {
  if (typeof item.value === "boolean") {
    if (item.key.endsWith("_configured")) return item.value ? "已配置" : "未配置";
    return item.value ? "已启用" : "已关闭";
  }
  if (item.value == null || item.value === "") return "—";
  if (item.unit === "bytes") return formatBytesReadable(item.value);
  const base =
    typeof item.value === "number" ? numberFormatter.format(item.value) : String(item.value);
  return item.unit ? `${base} ${item.unit}` : base;
}

export function isEditableTabKey(value: string | null): value is AdvancedSettingsTabKey {
  return ADVANCED_TABS.some((tab) => tab.key === value);
}
