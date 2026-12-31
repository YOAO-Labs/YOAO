import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { Client } from "../src/client.ts";
import { deleteDatasetReview } from "../src/features/dataset-writes.ts";
import {
  apiKeyActions,
  deployJobActions,
  reclamationActions,
  revokeApiKeyReview,
  validateApiKeyName,
  validateReclaimReason,
} from "../src/features/governance-writes.ts";
import { removeMemberReview, validateRoleChangeReason } from "../src/features/member-writes.ts";
import { Profiles } from "../src/runtime/profiles.ts";

const projectId = "10000000-0000-4000-8000-000000000001";
const memberId = "10000000-0000-4000-8000-000000000002";
const memberUserId = "10000000-0000-4000-8000-000000000003";
const datasetId = "10000000-0000-4000-8000-000000000004";
const keyId = "10000000-0000-4000-8000-000000000005";
const retirementId = "10000000-0000-4000-8000-000000000006";
const assetId = "10000000-0000-4000-8000-000000000007";
const itemId = "10000000-0000-4000-8000-000000000008";
const reclaimId = "10000000-0000-4000-8000-000000000009";
const verifyId = "10000000-0000-4000-8000-000000000010";
const asyncJobId = "10000000-0000-4000-8000-000000000011";
const deployJobId = "10000000-0000-4000-8000-000000000012";
const locationId = "10000000-0000-4000-8000-000000000013";
const creationId = "10000000-0000-4000-8000-000000000014";
const actor = {
  id: "20000000-0000-4000-8000-000000000001",
  name: "超管甲",
  role: "super_admin",
  edition: "team",
};

function makeProfiles() {
  const store = new Map();
  return new Profiles(
    {
      getItem: async (k) => store.get(k) ?? null,
      setItem: async (k, v) => {
        store.set(k, v);
      },
    },
    { available: async () => false },
  );
}

async function setupServer(t) {
  const state = {
    dropWrite: false,
    writeError: null,
    rolePreviewHandoff: false,
    rolePreviewBlockers: [],
    reclaimPreviewExpiresAt: "2099-01-01T00:00:00Z",
    reclaimPreviewEligible: true,
    reclaimPreviewBlockers: [],
    project: {
      id: projectId,
      display_id: "P-1",
      name: "治理项目",
      type_label: "目标检测",
      type_key: "image_detection",
      data_type: "image",
      owner_id: actor.id,
      owner_name: actor.name,
      member_count: 1,
      status: "in_progress",
      ai_enabled: false,
      ml_backend_id: null,
      classes: [],
      tool_bindings: {},
      total_tasks: 0,
      completed_tasks: 0,
      review_tasks: 0,
      in_progress_tasks: 0,
      ai_completed_tasks: 0,
      batch_summary: { total: 0, assigned: 0, in_review: 0 },
      due_date: null,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-30T01:00:00Z",
    },
    members: [
      {
        id: memberId,
        user_id: memberUserId,
        user_name: "李四",
        user_email: "lisi@example.com",
        role: "annotator",
        platform_role: "employee",
        version: 2,
        assigned_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
    ],
    datasets: [
      {
        id: datasetId,
        display_id: "DS-9",
        name: "待清理数据集",
        description: "",
        data_type: "image",
        is_temporal: false,
        has_scenes: false,
        file_count: 3,
        total_size: 512,
        created_by: actor.id,
        project_count: 0,
        archived_at: null,
        archived_by: null,
        lifecycle_revision: 1,
        axis_convention: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-30T01:00:00Z",
      },
    ],
    keys: [
      {
        id: keyId,
        name: "CI脚本密钥",
        key_prefix: "ak_123456789",
        scopes: ["datasets:read"],
        expires_at: null,
        last_used_at: null,
        revoked_at: null,
        created_at: "2026-12-01T00:00:00Z",
      },
    ],
    reclaimItems: [],
    verifyItems: [],
    reconciliation: {
      status: "idle",
      async_job_id: null,
      measured_at: "2026-12-30T01:00:00Z",
      last_success_at: "2026-12-30T01:00:00Z",
      counts: {},
      unknown: {},
      deltas: [],
      error_code: null,
    },
    deployJobs: [
      {
        id: deployJobId,
        status: "interrupted",
        phase: "recovering",
        action: "deploy_inference_container",
        deployment: "local-1",
        requires_inspection: true,
        created_at: "2026-12-30T01:00:00Z",
        updated_at: "2026-12-30T01:05:00Z",
        events: [],
      },
    ],
    writes: [],
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const method = req.method;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const reply = (code, data) => {
      if (code === 204) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };

    const isPreview = path.endsWith("/preview") || path.endsWith("/reclaim-preview");
    const isWrite =
      !isPreview &&
      (method === "PATCH" ||
        method === "PUT" ||
        method === "DELETE" ||
        (method === "POST" && !path.endsWith("/query")));
    if (isWrite) {
      state.writes.push({ method, path, body, key: req.headers["idempotency-key"] });
      if (state.dropWrite) return res.destroy();
      if (state.writeError) {
        const [code, detail] = state.writeError;
        state.writeError = null;
        return reply(code, { detail });
      }
    }

    if (method === "GET" && path === "/auth/me") return reply(200, actor);
    if (method === "GET" && path === "/projects/query")
      return reply(200, { items: [state.project], total: 1, next_cursor: null, has_more: false });
    if (method === "GET" && path === `/projects/${projectId}/access`)
      return reply(200, {
        user_id: actor.id,
        project_id: projectId,
        is_manager: true,
        capabilities: ["project.read", "project.manage", "member.read", "member.manage"],
      });
    if (method === "GET" && path === `/projects/${projectId}`) return reply(200, state.project);

    if (method === "GET" && path === `/projects/${projectId}/members`)
      return reply(200, state.members);
    if (method === "POST" && path === `/projects/${projectId}/members/${memberId}/role/preview`) {
      const m = state.members.find((x) => x.id === memberId);
      return reply(200, {
        member_id: memberId,
        user_id: memberUserId,
        current_role: m.role,
        current_version: m.version,
        target_role: body.project_role,
        requires_handoff: state.rolePreviewHandoff,
        blockers: state.rolePreviewBlockers,
        blocker_details: [],
        resource_snapshot: {},
        preview_token: "tok-member-v2",
      });
    }
    if (method === "PATCH" && path === `/projects/${projectId}/members/${memberId}/role`) {
      const m = state.members.find((x) => x.id === memberId);
      m.role = body.project_role;
      m.version++;
      return reply(200, m);
    }
    if (method === "DELETE" && path === `/projects/${projectId}/members/${memberId}`) {
      state.members = state.members.filter((x) => x.id !== memberId);
      return reply(204);
    }

    if (method === "GET" && path === "/datasets")
      return reply(200, {
        items: state.datasets,
        total: state.datasets.length,
        has_more: false,
        next_cursor: null,
      });
    if (method === "GET" && path === `/datasets/${datasetId}`) {
      const ds = state.datasets.find((d) => d.id === datasetId);
      return ds ? reply(200, ds) : reply(404, { detail: "Dataset not found" });
    }
    if (method === "GET" && path === `/datasets/${datasetId}/workbench`)
      return reply(200, {
        dataset_id: datasetId,
        projects: [],
        sources: [],
        availability_counts: {},
      });
    if (method === "DELETE" && path === `/datasets/${datasetId}`) {
      state.datasets = state.datasets.filter((d) => d.id !== datasetId);
      return reply(204);
    }

    if (method === "GET" && path === "/me/api-keys") return reply(200, state.keys);
    if (method === "PATCH" && path === `/me/api-keys/${keyId}`) {
      state.keys[0].name = body.name;
      return reply(200, state.keys[0]);
    }
    if (method === "DELETE" && path === `/me/api-keys/${keyId}`) {
      state.keys[0].revoked_at = "2026-12-30T08:00:00Z";
      return reply(204);
    }

    if (method === "GET" && path === "/storage/managed-original-reclamation") {
      return reply(200, {
        scope: "registered_managed_original_retirement_assertions",
        unit: "retirement_assertion",
        execution_permission: false,
        reclaimable_bytes: null,
        measured_at: "2026-12-30T01:00:00Z",
        counts: {
          total_assertions: 1,
          policy_candidate_assertions: 1,
          retained_assertions: 0,
          protected_assertions: 0,
          blocked_assertions: 0,
          known_asserted_bytes: 1024,
          unknown_size_assertions: 0,
          unknown_training_versions: 0,
          unknown_active_learning_rounds: 0,
        },
        items: [
          {
            id: retirementId,
            owner_type: "dataset_asset",
            dataset_id: datasetId,
            dataset_item_id: itemId,
            asset_id: assetId,
            auxiliary_original_id: null,
            status: "candidate",
            policy_candidate: true,
            size_bytes: 1024,
            identity_state: "resolved",
            policy_revision: 1,
            retired_at: "2026-12-20T00:00:00Z",
            blockers: [],
            retain_until: null,
            effective_retain_until: null,
            indefinite_retention: false,
            peer_assertions: 0,
            declared_backup_holds: 0,
            declared_migration_holds: 0,
            roots: {
              asset_locations: 0,
              dataset_items: 0,
              tasks: 0,
              task_dataset_links: 0,
              training_versions: 0,
              active_learning_roots: 0,
              ambiguous_legacy_tasks: 0,
            },
          },
        ],
        has_more: false,
        next_cursor: null,
        total: 1,
      });
    }
    if (
      method === "GET" &&
      path === `/storage/managed-original-retirements/${retirementId}/retention`
    ) {
      return reply(200, {
        retirement_id: retirementId,
        measured_at: "2026-12-30T01:00:00Z",
        coverage: "declared_requirements_only",
        execution_permission: false,
        policy_revision: 1,
        summary: {
          retain_until: null,
          indefinite_retention: false,
          effective_retain_until: null,
          peer_assertions: 0,
          backup_holds: 0,
          migration_holds: 0,
        },
        holds: [],
        total_holds: 0,
        has_more: false,
        next_cursor: null,
      });
    }
    if (
      method === "GET" &&
      path === `/storage/managed-original-retirements/${retirementId}/verifications`
    ) {
      return reply(200, {
        retirement_id: retirementId,
        measured_at: "2026-12-30T01:00:00Z",
        scope: "registered_retirement_assertion_only",
        execution_permission: false,
        can_start: true,
        blockers: [],
        max_bytes: 1048576,
        timeout_seconds: 30,
        items: state.verifyItems,
        has_more: false,
        next_cursor: null,
        total: state.verifyItems.length,
      });
    }
    if (
      method === "POST" &&
      path === `/storage/managed-original-retirements/${retirementId}/verifications`
    ) {
      state.verifyItems.unshift({
        id: verifyId,
        async_job_id: asyncJobId,
        status: "pending",
        outcome: null,
        error_code: null,
        requested_at: "2026-12-30T02:00:00Z",
        expected_size_bytes: 1024,
        context_matches: true,
        observed_size_bytes: null,
        expected_sha256: "abc",
        observed_sha256: null,
        unsettled_operation: false,
      });
      return reply(202, {
        retirement_id: retirementId,
        verification_id: verifyId,
        async_job_id: asyncJobId,
        existing: false,
      });
    }
    if (
      method === "GET" &&
      path === `/storage/managed-original-retirements/${retirementId}/reclaims`
    ) {
      return reply(200, {
        retirement_id: retirementId,
        measured_at: "2026-12-30T01:00:00Z",
        can_preview: true,
        blockers: [],
        max_bytes: 1048576,
        timeout_seconds: 30,
        items: state.reclaimItems,
        has_more: false,
        next_cursor: null,
        total: state.reclaimItems.length,
      });
    }
    if (
      method === "POST" &&
      path === `/storage/managed-original-retirements/${retirementId}/reclaim-preview`
    ) {
      return reply(200, {
        retirement_id: retirementId,
        measured_at: "2026-12-30T01:00:00Z",
        expires_at: state.reclaimPreviewExpiresAt,
        eligible: state.reclaimPreviewEligible,
        blockers: state.reclaimPreviewBlockers,
        impact_token: state.reclaimPreviewEligible ? "imp-tok-123" : null,
        expected_size_bytes: 1024,
        version_id: "ver-001",
        creation_id: creationId,
        location_id: locationId,
        irreversible: true,
      });
    }
    if (
      method === "POST" &&
      path === `/storage/managed-original-retirements/${retirementId}/reclaims`
    ) {
      state.reclaimItems.unshift({
        id: reclaimId,
        async_job_id: asyncJobId,
        retry_of_id: null,
        status: "pending",
        phase: "claimed",
        outcome: null,
        error_code: null,
        requested_at: "2026-12-30T02:00:00Z",
        started_at: null,
        completed_at: null,
        cancel_requested_at: null,
        expected_size_bytes: 1024,
        version_id: "ver-001",
        creation_id: creationId,
        location_id: locationId,
        delete_started: false,
        absence_proven: false,
        unsettled_operation: false,
      });
      return reply(202, {
        retirement_id: retirementId,
        reclaim_id: reclaimId,
        async_job_id: asyncJobId,
        existing: false,
      });
    }
    if (method === "GET" && path === "/storage/managed-original-reference-reconciliation")
      return reply(200, state.reconciliation);
    if (method === "POST" && path === "/storage/managed-original-reference-reconciliation") {
      state.reconciliation = {
        ...state.reconciliation,
        status: "pending",
        async_job_id: asyncJobId,
      };
      return reply(202, state.reconciliation);
    }

    if (method === "GET" && path === "/admin/plugin-deployments/jobs")
      return reply(200, {
        items: state.deployJobs,
        total: state.deployJobs.length,
        has_more: false,
        next_cursor: null,
      });
    if (method === "GET" && path === `/admin/plugin-deployments/jobs/${deployJobId}`) {
      const job = state.deployJobs.find((j) => j.id === deployJobId);
      return job ? reply(200, job) : reply(404, { detail: "插件部署任务不存在" });
    }
    if (method === "POST" && path === `/admin/plugin-deployments/jobs/${deployJobId}/acknowledge`) {
      state.deployJobs[0].status = "failed";
      return reply(200, state.deployJobs[0]);
    }
    if (method === "DELETE" && path === `/admin/plugin-deployments/jobs/${deployJobId}`) {
      state.deployJobs = state.deployJobs.filter((j) => j.id !== deployJobId);
      return reply(200, { deleted: true, job_id: deployJobId });
    }

    reply(404, { detail: `unhandled ${method} ${path}` });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const app = new Client(makeProfiles(), () => {});
  await app.start({ YOAO_BASE_URL: url, YOAO_API_KEY: "test-key" });
  return { app, state };
}

async function pickOption(app, matcher) {
  assert.equal(app.panel, "options", `expected options, got ${app.panel} (${app.error})`);
  const idx = app.picker.menu.items.findIndex((item) =>
    typeof matcher === "string" ? item.label === matcher : matcher.test(item.label),
  );
  assert.ok(
    idx >= 0,
    `option ${matcher} not found in ${app.picker.menu.items.map((i) => i.label)}`,
  );
  await app.pressOption(idx);
}

test("member role change (server preview + blockers + token) and typed member removal", async (t) => {
  const { app, state } = await setupServer(t);
  assert.throws(() => validateRoleChangeReason(" "), /原因/);
  assert.throws(
    () => removeMemberReview(projectId, state.members[0], actor, "错误名字"),
    /输入不匹配/,
  );

  await app.key("w");
  await pickOption(app, "项目资料");
  const memIdx = app.display.items.findIndex((i) => i.id === "members");
  app.display.row = memIdx;
  await app.key("enter");
  assert.equal(app.display.title, "项目成员");

  state.rolePreviewHandoff = true;
  await app.key("a");
  await pickOption(app, "更改成员项目角色");
  await pickOption(app, "变更为「审核员」");
  await app.submit("调整分工");
  assert.equal(app.display.kind, "confirm");
  assert.ok(app.display.command.blocked);
  await app.key("y");
  assert.match(app.error, /工作交接/);
  assert.equal(state.writes.length, 0);
  await app.key("escape");

  state.rolePreviewHandoff = false;
  await app.key("a");
  await pickOption(app, "更改成员项目角色");
  await pickOption(app, "变更为「审核员」");
  await app.submit("具备审核资质");
  assert.equal(app.display.kind, "confirm");
  assert.equal(app.display.command.blocked, undefined);
  await app.key("y");
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].method, "PATCH");
  assert.deepEqual(state.writes[0].body, {
    project_role: "reviewer",
    expected_version: 2,
    preview_token: "tok-member-v2",
    reason: "具备审核资质",
  });
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已变更并核验/);
  await app.key("escape");
  assert.equal(app.display.items[0].values.role, "审核员");

  await app.key("a");
  await pickOption(app, /移出此项目成员/);
  await app.submit("李四");
  state.members[0].version = 99;
  const writesBefore = state.writes.length;
  await app.key("y");
  assert.match(app.error, /状态已过期/);
  assert.equal(state.writes.length, writesBefore);

  await app.key("r");
  await app.key("a");
  await pickOption(app, /移出此项目成员/);
  await app.submit("lisi@example.com");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "DELETE");
  assert.equal(app.display.kind, "receipt");
  await app.key("escape");
  assert.equal(app.display.items.length, 0);
});

test("dataset irreversible deletion (typed name + Idempotency-Key + 409 source_in_use + deskParent refresh)", async (t) => {
  const { app, state } = await setupServer(t);
  assert.throws(() => deleteDatasetReview(state.datasets[0], actor, "不匹配名称"), /输入不匹配/);

  await app.key("b");
  await app.key("enter");
  assert.equal(app.display.title, "数据集详情");

  await app.key("a");
  await pickOption(app, /删除此数据集/);
  await app.submit("待清理数据集");
  state.writeError = [409, { code: "source_in_use", message: "in use" }];
  await app.key("y");
  assert.match(app.error, /仍被项目或其他资源引用/);
  assert.equal(app.display.title, "数据集详情");

  await app.key("a");
  await pickOption(app, /删除此数据集/);
  await app.submit("待清理数据集");
  await app.key("y");
  const delReq = state.writes.at(-1);
  assert.equal(delReq.method, "DELETE");
  assert.match(delReq.key, /^[a-f\d-]{36}$/i);
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已删除并核验/);
  await app.key("escape");
  assert.equal(app.display.title, "数据集");
  assert.equal(app.display.items.length, 0);
});

test("API keys: rename (PATCH), typed irreversible revoke (DELETE 204), no secrets, stale & non-active rejected", async (t) => {
  const { app, state } = await setupServer(t);
  assert.throws(() => validateApiKeyName(""), /密钥名称/);
  assert.throws(() => revokeApiKeyReview(state.keys[0], actor, "wrong"), /输入不匹配/);
  assert.deepEqual(
    apiKeyActions({ ...state.keys[0], revoked_at: "2026-12-30T00:00:00Z" }, actor),
    [],
  );

  await app.key("h");
  const keyIdx = app.display.items.findIndex((i) => i.values.name === "API Key");
  app.display.row = keyIdx;
  await app.key("enter");
  assert.equal(app.display.title, "API 密钥");

  await app.key("a");
  await pickOption(app, "重命名此 API 密钥");
  await app.submit("CI只读密钥");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "PATCH");
  assert.deepEqual(state.writes.at(-1).body, { name: "CI只读密钥" });
  await app.key("escape");
  assert.equal(app.display.items[0].values.name, "CI只读密钥");

  await app.key("a");
  await pickOption(app, /吊销此 API 密钥/);
  await app.submit("CI只读密钥");
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "DELETE");
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已吊销并核验/);
  await app.key("escape");
  assert.equal(app.display.items[0].values.status, "已吊销");
});

test("storage reclamation (verification 202, reclaim preview + expired token + impact_token 202, reconciliation) & deploy jobs", async (t) => {
  const { app, state } = await setupServer(t);
  assert.throws(() => validateReclaimReason("short"), /至少需要 8 个字符/);
  const nonAdmin = { ...actor, role: "project_admin" };
  assert.deepEqual(reclamationActions(retirementId, "reclaims", true, nonAdmin), []);
  assert.deepEqual(deployJobActions(state.deployJobs[0], nonAdmin), []);

  await app.key("o");
  const recIdx = app.display.items.findIndex((i) => i.values.name === "原件回收");
  app.display.row = recIdx;
  await app.key("enter");
  assert.equal(app.display.title, "托管原件保留与回收");

  await app.key("enter");
  assert.equal(app.display.title, "周期引用核对");
  await app.key("a");
  await pickOption(app, /启动引用对账/);
  await app.key("y");
  assert.equal(state.writes.at(-1).path, "/storage/managed-original-reference-reconciliation");
  await app.key("escape");
  await app.key("escape");

  app.display.row = 1;
  await app.key("enter");
  await app.key("f");
  await pickOption(app, "内容核验历史");
  await app.key("a");
  await pickOption(app, /启动内容核验/);
  await app.key("y");
  assert.match(state.writes.at(-1).path, /\/verifications$/);
  await app.key("escape");

  await app.key("f");
  await pickOption(app, "准确版本回收历史");
  state.reclaimPreviewExpiresAt = "2020-01-01T00:00:00Z";
  await app.key("a");
  await pickOption(app, /预审并启动准确版本回收/);
  await app.submit("已完成外部备份核验，确认回收原件");
  const writesBeforeExp = state.writes.length;
  await app.key("y");
  assert.match(app.error, /已过期/);
  assert.equal(state.writes.length, writesBeforeExp);

  state.reclaimPreviewExpiresAt = "2099-01-01T00:00:00Z";
  await app.key("a");
  await pickOption(app, /预审并启动准确版本回收/);
  await app.submit("已完成外部备份核验，确认回收原件");
  await app.key("y");
  assert.match(state.writes.at(-1).path, /\/reclaims$/);
  assert.equal(state.writes.at(-1).body.impact_token, "imp-tok-123");
  assert.equal(app.display.kind, "receipt");
  assert.match(app.display.title, /已受理并核验/);
  await app.key("escape");

  await app.key("h");
  const depIdx = app.display.items.findIndex((i) => i.values.name === "插件部署器");
  app.display.row = depIdx;
  await app.key("enter");
  const jobsIdx = app.display.items.findIndex((i) => i.values.name === "部署任务");
  app.display.row = jobsIdx;
  await app.key("enter");
  await app.key("enter");
  assert.equal(app.display.title, "部署任务进度");

  await app.key("a");
  await pickOption(app, "确认并解锁中断的部署任务");
  await app.key("y");
  assert.equal(
    state.writes.at(-1).path,
    `/admin/plugin-deployments/jobs/${deployJobId}/acknowledge`,
  );
  await app.key("escape");
  assert.match(app.display.summary, /失败/);

  await app.key("a");
  await pickOption(app, /删除此已结束的部署任务记录/);
  await app.key("y");
  assert.equal(state.writes.at(-1).method, "DELETE");
  assert.equal(app.display.kind, "receipt");
  await app.key("escape");
  assert.equal(app.display.title, "部署任务");
  assert.equal(app.display.items.length, 0);
});
