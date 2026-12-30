import assert from "node:assert/strict";
import test from "node:test";
import { inferenceRows } from "../src/features/plugins-inference.ts";

const root = { role: "super_admin", edition: "team" };
const id = "11111111-1111-4111-8111-111111111111";
const hash = "d".repeat(64);
const asset = { path: "models/CANARY.onnx", sha256: hash, size_bytes: 3 };
const selection = (model_id, variants) => ({
  model_id,
  variants,
  asset_free: false,
  assets: [asset],
});

function weights(selections) {
  const manifest = {
    plugin_id: "rapidocr",
    version: "2.0",
    asset_manifest_sha256: hash,
    resource: { device: "cpu" },
    models: [],
    weight_plan: { selections, weights: [{ ...asset, id: "ocr", license: "Apache-2.0" }] },
  };
  const rows = inferenceRows({
    registry_id: "22222222-2222-4222-8222-222222222222",
    installation: { installation_id: id, manifest, resource: { logical_device: "cpu" } },
  });
  const route = rows.find((row) => row.id === "approval").link;
  const descriptor = {
    plugin_id: manifest.plugin_id,
    plugin_version: manifest.version,
    asset_manifest_sha256: hash,
    selections,
  };
  return {
    plan: rows.filter((row) => row.id.startsWith("selection:")),
    approvals: (approved, actor = root) =>
      route.load(
        async (...args) => {
          assert.deepEqual(args, [`/admin/ml-integrations/plugins/installations/${id}/assets`]);
          return {
            revision: 2,
            decision: { descriptor, approved, expected_installation_revision: 2 },
          };
        },
        null,
        actor,
      ),
  };
}

const variant = (row) => row.facts.find((field) => field.label === "变体").value;

test("同一模型的计划、审批列表与详情区分语言和系列，审批按完整组合匹配", async () => {
  const { plan, approvals } = weights([
    selection("rapidocr-v4", { lang: "zh" }),
    selection("rapidocr-v4", { lang: "en" }),
    selection("detect", { series: "yolov8", size: "s" }),
    selection("detect", { series: "yolo11", size: "s" }),
  ]);
  const result = await approvals([
    { model_id: "rapidocr-v4", variants: { lang: "en" } },
    { model_id: "detect", variants: { size: "s", series: "yolo11" } },
  ]);
  const variants = ["lang=zh", "lang=en", "series=yolov8、size=s", "series=yolo11、size=s"];
  assert.deepEqual(plan.map(variant), variants);
  assert.deepEqual(result.items.map(variant), variants);
  assert.deepEqual(
    result.items.map((row) => row.values.variant),
    variants,
  );
  assert.deepEqual(
    result.items.map((row) => row.values.state),
    ["未批准", "已批准", "未批准", "已批准"],
  );
  for (const [i, row] of plan.entries()) assert.ok(row.values.summary.includes(variants[i]));
  await assert.rejects(approvals([], { ...root, role: "project_admin" }), { status: 403 });
});

test("隐藏的参数仍参与审批匹配；变体值不回显凭据、主机、路径或命令", async () => {
  const first = { lang: "zh-Hans", internal_CANARY: "CANARY1" };
  const second = { ...first, internal_CANARY: "CANARY2" };
  const hidden = [
    { series: "Bearer CANARY" },
    { lang: "en_token_CANARY" },
    { lang: "ak_CANARY" },
    { series: "CANARY.internal" },
    { series: "192.168.13.10" },
    { series: "/private/CANARY" },
    { size: "$(echo CANARY)" },
    { lang: "en\x1b[31mCANARY" },
    { series: "CANARY".repeat(20) },
  ];
  const { plan, approvals } = weights(
    [first, second, ...hidden].map((variants) => selection("ocr", variants)),
  );
  const page = await approvals([{ model_id: "ocr", variants: second }]);
  assert.doesNotMatch(JSON.stringify([plan, page]), /CANARY|192\.168\.13\.10/);
  assert.match(variant(page.items[0]), /lang=zh-Hans.*隐藏/);
  assert.equal(page.items[0].values.state, "未批准");
  assert.equal(page.items[1].values.state, "已批准");
  for (const row of page.items.slice(2)) assert.match(variant(row), /隐藏/);
});

test("无效的变体容器不能冒充默认组合，非字符串值不转为可见参数", async () => {
  const { approvals } = weights([selection("ocr", {})]);
  await assert.rejects(approvals([{ model_id: "ocr", variants: [] }]), /格式不正确/);
  assert.throws(() => weights([selection("ocr", { lang: { token: "CANARY" } })]), /格式不正确/);
});
