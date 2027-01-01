<div align="center">

<img src="./apps/web/public/ai-annotation-platform-icon.svg" alt="YOAO" width="88">

<h1>YOAO</h1>

<p><strong>You Only Annotate Once — Open-source multimodal AI-assisted data annotation and online learning platform</strong></p>

<p>
  <a href="https://github.com/YOAO-Labs/YOAO/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/YOAO-Labs/YOAO/actions/workflows/ci.yml/badge.svg?branch=dev"></a>
  <a href="https://github.com/YOAO-Labs/YOAO-Docs/actions/workflows/docs-deploy.yml"><img alt="Docs" src="https://github.com/YOAO-Labs/YOAO-Docs/actions/workflows/docs-deploy.yml/badge.svg?branch=main"></a>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-blue"></a>
</p>

<p>
  <strong>English</strong>
  ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<p>
  <a href="https://yoao-labs.github.io/YOAO-Docs/">Docs</a>
  ·
  <a href="#key-features">Features</a>
  ·
  <a href="#quick-start">Quick Start</a>
  ·
  <a href="https://yoao-labs.github.io/YOAO-Docs/api/">API</a>
  ·
  <a href="./CHANGELOG.md">Changelog</a>
</p>

</div>

<p align="center">
  <img src="./docs/assets/readme/ai-assisted-annotation-poster.webp" alt="YOAO multimodal AI-assisted annotation workbench" width="100%">
</p>

YOAO is an open-source, self-hostable multimodal AI-assisted data annotation platform covering the full production lifecycle across **images, video, and 3D point clouds**.

More than a labeling canvas, YOAO brings **dataset management, a multimodal workbench, interactive AI and batch preannotation, review workflows, and an online training loop** into one system—models accelerate labeling, humans make the final call, and the platform preserves data lineage and quality.

## Key Features

- **Multimodal Workbench**: Annotate images (bounding boxes, rotated boxes, polygons, polylines, keypoints, native raster masks, OCR, tiled large images), video tracks (keyframe interpolation, cross-frame tracking, segment navigation), and 3D point clouds (3D boxes, point segmentation, multi-camera projection, on-demand LOD loading) in one workspace.
- **Interactive AI & Batch Preannotation**: Built-in SAM interactive tools (Smart Point, Smart Box, Magic Box, Exemplar) and per-task inference alongside multi-stage batch preannotation pipelines and async queues, with full auditability for human acceptance, edits, and undo.
- **Plugin panels**: Inspect image and video tasks with project-approved plugins. Review suggested geometry or attribute changes before committing them. Confirmed edits support version-checked undo and redo; review mode is read-only.
- **Data → Training → Model Loop**: Freeze filtered training dataset versions, run controlled GPU/CPU training executors (Ultralytics YOLO, LibreYOLO), compare experiments, run per-sample evaluation and active learning selection, and publish trained models back into projects for preannotation.
- **Production Datasets & Flexible Storage**: Unified multimodal intake, dedicated dataset workbench with anomaly and duplicate checks, resumable chunked uploads, in-place referencing or managed import from local directories, S3, and read-only SFTP, periodic incremental sync, and cross-network read-only Site Agents.
- **Collaboration, Review & Export**: Multi-view Data Manager, role and project permission separation, batch assignment, review workbench, discussion threads, and 11 built-in format families (COCO, YOLO, DAVIS, MOT, KITTI, NuScenes, and more) with multi-target export. See [Import & Export Formats](https://yoao-labs.github.io/YOAO-Docs/user-guide/reference/export-formats).
- **Plugin Marketplace & Open Ecosystem**: Decoupled inference, trainer, format-adapter, and theme plugins installed from [YOAO-Plugins](https://github.com/YOAO-Labs/YOAO-Plugins) or custom repositories, Team and Personal editions, full OpenAPI contracts, `yoao-sdk` (Python SDK / CLI), and standalone `yoao-tui`.

Both editions use the Plugin Marketplace for inference. Install a plugin or connect a running service with a valid plugin manifest. Existing plugins keep working. Reconnect legacy services through the marketplace before using them for inference.

The workbench reads inference controls and model variants from `/setup`. For video propagation, use the platform's `tracker_options` rather than combining capabilities from separate services. Plugins can [customize tracker labels and descriptions](https://yoao-labs.github.io/YOAO-Docs/plugins/protocols/inference-v2#tracker-ui) without installing panel code.

For custom workbench panels, enable `PLUGIN_SANDBOX_WEB_ENABLED` or `PLUGIN_SANDBOX_DESKTOP_ENABLED` on the API. Install a signed frontend package from a file or URL, then enable it for the intended projects. For managed inference, attach the signed panel archive during deployment or update instead. It contains `manifest.json`, `manifest.sig.json`, `backend-artifact.json` (the pinned image, or the uv source and lockfile digests), and the declared prebuilt `panel.worker.js` files. Use `POST /api/v1/admin/plugin-deployments/panel-preflight` to review the permissions before submitting `panel_bundle` with the deployment. Direct services cannot deliver panel scripts.

Image analysis is opt-in. Opening a panel does not send the image. In annotation or review, the workbench identifies the model before sending a request to `POST /api/v1/projects/{project_id}/plugins/{installation_id}/image-analysis/{method}`. Only the approved backend receives access to the current image. The sandbox can adjust the temporary heatmap without reading the image or modifying annotations.

<table>
  <tr>
    <td width="33%" align="center">
      <img src="./docs/assets/readme/video-track.webp" alt="Video tracking and timeline workbench" width="100%">
      <br><sub>Video Track Workbench</sub>
    </td>
    <td width="33%" align="center">
      <img src="./docs/assets/readme/pointcloud.webp" alt="3D point cloud and multi-camera projection workbench" width="100%">
      <br><sub>3D Point Cloud & Multi-Camera Sync</sub>
    </td>
    <td width="33%" align="center">
      <img src="./docs/assets/readme/data-manager.webp" alt="Data Manager project dataset views" width="100%">
      <br><sub>Data Manager</sub>
    </td>
  </tr>
</table>

## Tech Stack & Ecosystem

| Layer              | Technologies                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------- |
| Frontend           | React 19 · TypeScript · Vite · Konva · Three.js · WebGPU                                 |
| Backend            | FastAPI · SQLAlchemy 2 · Celery · PostgreSQL 16 · Redis 7 · S3 (RustFS / MinIO) · DuckDB |
| AI & Training      | Grounded-SAM-2 · SAM 3 · Ultralytics YOLO · LibreYOLO · ONNX Runtime · RapidOCR          |
| Docs & Integration | VitePress · OpenAPI · `yoao-sdk` (Python SDK / CLI) · standalone `yoao-tui`              |

## Release Artifacts

**YOAO Personal desktop previews** · [Downloads](https://github.com/YOAO-Labs/YOAO/releases) · [Code signing policy](./CODE_SIGNING_POLICY.md). Windows previews are unsigned. Check the release notes and SHA-256 checksums before installing.

On first launch, YOAO Personal can download RustFS or use an existing official executable matching the displayed version and platform. YOAO verifies the file, starts and stops RustFS locally, and reuses it offline.

| Artifact                    | Official Entry                                                                                                                                 | How to Choose                                                                                                                                                                                                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform source & notes     | [YOAO Tags](https://github.com/YOAO-Labs/YOAO/tags) · [Releases](https://github.com/YOAO-Labs/YOAO/releases)                                   | Check out a release tag and initialize submodules; production Compose builds API and Web from source. Source archives are not binaries.                                                                                                                                                |
| Standalone TUI (`yoao-tui`) | [YOAO Releases](https://github.com/YOAO-Labs/YOAO/releases) · [Code signing policy](./CODE_SIGNING_POLICY.md)                                  | Download `yoao-tui-<version>-linux-x86_64.tar.gz`, verify SHA-256 and GPG `.asc`, then unpack whole directory. Verified on Ubuntu 24.04 x86_64 (`glibc >= 2.39`), no Python needed.                                                                                                    |
| Python SDK & CLI            | [PyPI `yoao-sdk`](https://pypi.org/project/yoao-sdk/) · [YOAO Releases](https://github.com/YOAO-Labs/YOAO/releases)                            | Install with `pip install yoao-sdk` (or `[cli]`, `[streams]`, `[plugins]`, `[protocol]`). `yoao-sdk` is versioned independently on `sdk-vX.Y.Z` tags. Interactive TUI moved to standalone `yoao-tui`.                                                                                  |
| Plugin development SDK      | [PyPI `yoao-plugin-sdk`](https://pypi.org/project/yoao-plugin-sdk/) · [npm `@yoao/plugin-sdk`](https://www.npmjs.com/package/@yoao/plugin-sdk) | Install Python plugins runtime via `pip install yoao-plugin-sdk` or JS/TS CLI via `npm install @yoao/plugin-sdk`. Source in [packages/plugin-sdk-python](./packages/plugin-sdk-python) and [packages/plugin-sdk-js](./packages/plugin-sdk-js) on independent `plugin-sdk-vX.Y.Z` tags. |
| Official plugins & weights  | [YOAO-Plugins Catalog](https://github.com/YOAO-Labs/YOAO-Plugins/blob/main/catalog-index.json)                                                 | Select a pinned source snapshot for uv or a digest-pinned container image. Verify model weights and licenses separately.                                                                                                                                                               |
| Docs & OpenAPI              | [YOAO-Docs](https://yoao-labs.github.io/YOAO-Docs/) · [Live OpenAPI](https://yoao-labs.github.io/YOAO-Docs/openapi.json)                       | Online docs track the source repo. For a specific release, compare against `apps/api/openapi.snapshot.json` at that tag.                                                                                                                                                               |

Candidate archives, build reports, and receipts in [Release Verify](https://github.com/YOAO-Labs/YOAO/actions/workflows/release-verify.yml) are for CI verification only. For installed file locations on hosts and SSH targets, see [Host & SSH Endpoints](https://yoao-labs.github.io/YOAO-Docs/ops/deploy/ml-backend-maintenance#artifact-paths).

**Headless management:** [Build or unpack the standalone `yoao-tui` client](./apps/tui/README.md) to manage YOAO over SSH without installing Python or `yoao-sdk`. Browse Data Manager tasks, objects, tracks, filtered statistics and member performance, and manage private views. Press `w` for dashboards, project settings, batches, work queues and discussions, `k` for global search, or `n` for notifications (including mark-read and in-app preference toggles). Use `b` for datasets, samples, sources, quality, frozen versions and permitted dataset/scan operations. Press `h` for platform governance (plugins, deployments, service health, users, audit events, analytics, feedback, personal API key management and system settings). Administrators can use `o` to inspect storage and reclamation, and `m` to trace prediction failures, model services, training runs, evaluation and release history. With permission, run previewed or explicitly confirmed management actions (assignments, exports, project/batch/dataset/AI controls, member role changes/removal, API key rename/revoke, reclamation and deployer job actions), track jobs and download results to the terminal host. `yoao-tui` is the sole interactive terminal client; `yoao-sdk` keeps the `yoao` CLI for scripting and automation.

## Quick Start

Prerequisites: `Node.js >= 22` · `pnpm >= 10` (or `corepack`) · `Python 3.11 / 3.12` · `uv` · `ffmpeg` · `libvips` (optional for host image-pyramid paths) · Linux `bubblewrap` (`bwrap`, for host worker isolation).

- **Docker-free direct host install (default)**: requires local PostgreSQL 16+, Redis 7+, and an S3-compatible server (`rustfs`, `minio`, or `seaweedfs`). Run:

```bash
pnpm setup              # checks tools, syncs deps, starts local PG/Redis/S3, migrates DB, grants restricted roles, bootstraps default dev admin (admin / 123456), configures yoao-host
pnpm dev:up             # starts host API (:8000), Celery workers, and Beat via scripts/ops/yoao-host.py
pnpm dev:web            # starts Vite dev server (:3000; pass PORT=3002 if occupied)
```

- **Docker Compose dev mode (optional)**: requires `Docker Compose v2`. Run `pnpm setup:compose`, then `docker compose up -d --build --wait`.
- **Local development**: [First-Time Setup](https://yoao-labs.github.io/YOAO-Docs/dev/tutorials/local-dev) · [Local Command Reference](./DEV.md)
- **Self-hosted & LAN deployment**: [Deployment & Operations](https://yoao-labs.github.io/YOAO-Docs/ops/) (default processes and optional modules: [Module Deployment Boundaries](https://yoao-labs.github.io/YOAO-Docs/dev/concepts/module-deployment))
- **Preview docs locally**: In the separate [YOAO-Docs](https://github.com/YOAO-Labs/YOAO-Docs) repository:

```bash
pnpm install
pnpm dev
```

## Documentation

- **[Online Documentation](https://yoao-labs.github.io/YOAO-Docs/)** — Full user, developer, API, and operations documentation
- **[User Guide](https://yoao-labs.github.io/YOAO-Docs/user-guide/)** — Projects, datasets, multimodal workbench, AI preannotation, review, and online learning
- **[Plugin Installation & Management](https://yoao-labs.github.io/YOAO-Docs/plugins/manage/inference-install)** — Managed container and standalone `uv` installs, on-demand weights, SSH data channels, and recovery. Official `uv` updates require confirmation when the selected runtime target adds capabilities.
- **[Deployment hosts and jobs](https://yoao-labs.github.io/YOAO-Docs/plugins/manage/)**: Super admins can pair runners and review deployment jobs at `/plugins/deployers`. Manage SSH host trust separately at `/remote-nodes`.
- **[Developer Guide](https://yoao-labs.github.io/YOAO-Docs/dev/)** — Architecture concepts, local setup ([DEV.md](./DEV.md)), Python SDK, and plugin protocols
- **[API Reference](https://yoao-labs.github.io/YOAO-Docs/api/)** — OpenAPI specification and module integration guides
- **[Deployment & Operations](https://yoao-labs.github.io/YOAO-Docs/ops/)** — Docker Compose, LAN production stack, Site Agents, monitoring, and backup/restore
- **[Changelog](./CHANGELOG.md)** — Release history

## License

First-party code is licensed under the [MIT License](./LICENSE). Third-party dependencies, vendored code, and model weights remain under their respective licenses.
