# 个人桌面版（YOAO Personal Desktop）

## 本地开发与测试

在仓库根目录执行：

```bash
pnpm --dir apps/desktop test
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop build
```

## 运行时打包

Apple 芯片的 Mac 上先准备 Xcode 命令行工具、Pixi、Valkey 和项目开发依赖。在仓库根目录执行以下命令。构建依赖只需安装在打包机上。

```bash
pixi install --locked --manifest-path apps/desktop/packaging/macos/pixi.toml
node apps/desktop/scripts/assemble-runtime.mjs --strict
```

macOS 和 Linux 从校验过的 PostgreSQL 源码构建，随包安装时区数据、pgcrypto 和 btree_gist。Linux 打包机需要编译工具、OpenSSL 和 zlib 开发包及 patchelf。使用 `--postgres-prefix` 指定其他安装时，`initdb -s` 必须解析到包内的 share 目录。

个人桌面版在首次启动和升级时自动补齐任务恢复、任务发布、导出执行、图片和视频处理的独立数据库账号。桌面端在私有的 `desktop.env` 中保存连接，托管 PostgreSQL 在 Alembic 迁移成功后授予对应函数权限。任务恢复进程同时使用恢复和发布连接，两者必须指向同一数据库并使用不同账号。无需在仓库 `.env` 中配置这些桌面账号。

macOS 使用锁定的 conda-forge 构建。更新 FFmpeg 时，同步更新 Pixi 锁文件和 `apps/desktop/packaging/runtime-sources.json` 中源码地址与 SHA-256。保留 Pixi 包缓存中的构建配方直到装配结束。发布 DMG 时保留配套的 `*-ffmpeg-source.zip` 和校验文件。三平台分别核对 FFmpeg 和 FFprobe 的构建参数与许可输出，实际许可见 `THIRD-PARTY-NOTICES.txt`。
