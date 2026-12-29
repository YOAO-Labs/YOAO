# 0222 — 个人桌面版运行依赖与数据库权限

- **Status:** Proposed
- **Date:** 2026-12-29
- **Deciders:** Maintainers

## Context

个人版需要在没有构建工具的机器上启动。直接改写现成 PostgreSQL 安装路径可能让时区和扩展仍指向构建机。复用 Python 构建目录还可能将已经删除的模块带入安装包。

## Decision

macOS 和 Linux 从校验过的源码构建 PostgreSQL。打包时从干净的源码副本构建 Python 包，解析 macOS 传递依赖时保留原库位置以解析 `@loader_path`。macOS 的 LGPL 版 FFmpeg 不含 libx264，桌面端使用 OpenH264 编码视频。

个人版在同一个数据库中保留各模块的函数权限边界。迁移进程负责创建专用登录角色并授权，后台进程无需共享管理员凭据。Windows 上 PostgreSQL 降权后可能无法读取继承管理员权限的文件，因此初始化时通过原生私有文件接口创建口令文件。

## Consequences

构建机需要编译工具和相应的媒体组件。发布时需核对实际 FFmpeg 构建许可及配套源码，并在无构建机依赖的环境验证数据库初始化与视频转码。数据库升级时需同步验证各后台角色的函数权限。
