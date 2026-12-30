#!/usr/bin/env node
/**
 * 把浏览器「复制参数」得到的 JSON 写入正式配置 web/public/data/manifest.json。
 *
 * 输入（两种可同时出现，也可只出现一种）：
 * {
 *   "modelPoses": {
 *     "a1": { "lng": 113.352292, "lat": 34.710705, "rotation": 0, "scale": 1, "heightOffset": 0 }
 *   },
 *   "planParams": {
 *     "plan-phase1": { "lng": 113.350000, "lat": 34.709000, "widthM": 1104.9, "heightM": 1016.2, "rotation": 0 }
 *   }
 * }
 *
 * 保护规则：
 *   - 默认只允许写入「尚不存在」或「与现值一致」的条目；
 *   - 目标已有不同值时拒绝整批写入，必须显式 --replace；
 *   - 只改动命中条目的位姿/参数，绝不重排、不重算、不触碰其他模型与图纸。
 *
 * 用法：
 *   node scripts/apply-calibration.mjs --file params.json
 *   Get-Clipboard | node scripts/apply-calibration.mjs
 *   加入 --replace 覆盖已有校准；加入 --dry-run 只打印将要发生的改动。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// CAMPUS_MANIFEST 仅用于演练/测试，生产默认写 web/public/data/manifest.json
const MANIFEST_PATH = process.env.CAMPUS_MANIFEST
  ? path.resolve(process.env.CAMPUS_MANIFEST)
  : path.join(WEB_ROOT, 'public/data/manifest.json');

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);
const option = (flag) => {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
};
const REPLACE = has('--replace');
const DRY_RUN = has('--dry-run');

const EPS = {
  lng: 1e-6,
  lat: 1e-6,
  widthM: 0.1,
  heightM: 0.1,
  rotation: 1e-2,
  scale: 1e-4,
  heightOffset: 1e-3,
};

const MODEL_KEYS = ['lng', 'lat', 'rotation', 'scale', 'heightOffset'];
const PLAN_KEYS = ['lng', 'lat', 'widthM', 'heightM', 'rotation'];

const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/** WGS84 经纬度 -> ECEF，与 Cesium Cartesian3.fromDegrees 同一口径 */
const A = 6378137;
const E2 = 6.69437999014e-3;
function ecef(lng, lat) {
  const radLng = (lng * Math.PI) / 180;
  const radLat = (lat * Math.PI) / 180;
  const sinLat = Math.sin(radLat);
  const n = A / Math.sqrt(1 - E2 * sinLat * sinLat);
  return [
    n * Math.cos(radLat) * Math.cos(radLng),
    n * Math.cos(radLat) * Math.sin(radLng),
    n * (1 - E2) * sinLat,
  ];
}
function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** manifest 里的图纸配置 -> 运行时 PlanParams */
function planParamsOf(cfg) {
  const rotation = finite(cfg.rotation) ? cfg.rotation : 0;
  if ([cfg.west, cfg.south, cfg.east, cfg.north].every(finite)) {
    const lng = (cfg.west + cfg.east) / 2;
    const lat = (cfg.south + cfg.north) / 2;
    return {
      lng,
      lat,
      widthM: distance(ecef(cfg.west, lat), ecef(cfg.east, lat)),
      heightM: distance(ecef(lng, cfg.south), ecef(lng, cfg.north)),
      rotation,
    };
  }
  if (cfg.center && finite(cfg.center.lng) && finite(cfg.center.lat) && finite(cfg.widthM) && finite(cfg.heightM)) {
    return { lng: cfg.center.lng, lat: cfg.center.lat, widthM: cfg.widthM, heightM: cfg.heightM, rotation };
  }
  return null;
}

function modelPoseOf(layer) {
  return {
    lng: finite(layer.origin?.lng) ? layer.origin.lng : 0,
    lat: finite(layer.origin?.lat) ? layer.origin.lat : 0,
    rotation: finite(layer.rotation) ? layer.rotation : 0,
    scale: finite(layer.scale) && layer.scale > 0 ? layer.scale : 1,
    heightOffset: finite(layer.heightOffset) ? layer.heightOffset : 0,
  };
}

const diffFields = (current, incoming, keys) => {
  if (!current) return [];
  const diffs = [];
  for (const key of keys) {
    const tolerance = EPS[key] ?? 1e-6;
    if (Math.abs(current[key] - incoming[key]) > tolerance) {
      diffs.push({ field: key, current: current[key], incoming: incoming[key] });
    }
  }
  return diffs;
};

function readInput() {
  const file = option('--file');
  const raw = file ? fs.readFileSync(path.resolve(file), 'utf8') : fs.readFileSync(0, 'utf8');
  const text = raw.trim();
  if (!text) throw new Error('没有收到参数 JSON：请用 --file 指定文件，或从剪贴板管道传入');
  return JSON.parse(text);
}

function validatePose(id, pose) {
  if (!pose || typeof pose !== 'object') throw new Error(`modelPoses.${id} 不是对象`);
  for (const key of MODEL_KEYS) {
    if (!finite(pose[key])) throw new Error(`modelPoses.${id}.${key} 必须是数字`);
  }
  if (pose.scale <= 0) throw new Error(`modelPoses.${id}.scale 必须大于 0`);
}

function validatePlan(id, params) {
  if (!params || typeof params !== 'object') throw new Error(`planParams.${id} 不是对象`);
  for (const key of PLAN_KEYS) {
    if (!finite(params[key])) throw new Error(`planParams.${id}.${key} 必须是数字`);
  }
  if (params.widthM <= 0 || params.heightM <= 0) throw new Error(`planParams.${id} 宽高必须大于 0`);
}

function main() {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const input = readInput();
  const conflicts = [];
  const applied = [];
  const unchanged = [];

  const modelPoses = input.modelPoses ?? {};
  const planParams = input.planParams ?? {};
  if (!Object.keys(modelPoses).length && !Object.keys(planParams).length) {
    throw new Error('输入里既没有 modelPoses 也没有 planParams');
  }

  for (const [id, pose] of Object.entries(modelPoses)) {
    validatePose(id, pose);
    const layer = (manifest.modelLayers ?? []).find((item) => item.id === id);
    if (!layer) {
      throw new Error(`manifest.modelLayers 里没有 id="${id}"。新增模型请先在 manifest 中追加图层条目，再写入位姿`);
    }
    const current = modelPoseOf(layer);
    const diffs = diffFields(current, pose, MODEL_KEYS);
    if (!diffs.length) {
      unchanged.push({ kind: 'modelPose', id });
      continue;
    }
    if (!REPLACE) {
      conflicts.push({ kind: 'modelPose', id, diffs });
      continue;
    }
    layer.origin = { ...(layer.origin ?? {}), lng: pose.lng, lat: pose.lat };
    layer.rotation = pose.rotation;
    layer.scale = pose.scale;
    layer.heightOffset = pose.heightOffset;
    if (layer.buildingCode) {
      const building = (manifest.buildings ?? []).find((item) => item.code === layer.buildingCode);
      if (building) building.origin = { ...(building.origin ?? {}), lng: pose.lng, lat: pose.lat };
    }
    applied.push({ kind: 'modelPose', id, value: pose, replaced: diffs.length > 0 });
  }

  for (const [id, params] of Object.entries(planParams)) {
    validatePlan(id, params);
    const plan = (manifest.plans ?? []).find((item) => item.id === id);
    if (!plan) {
      throw new Error(`manifest.plans 里没有 id="${id}"。新增图纸请先在 manifest 中追加条目，再写入参数`);
    }
    const current = planParamsOf(plan);
    const diffs = diffFields(current, params, PLAN_KEYS);
    if (!diffs.length) {
      unchanged.push({ kind: 'planParams', id });
      continue;
    }
    if (!REPLACE) {
      conflicts.push({ kind: 'planParams', id, diffs });
      continue;
    }
    // 统一收敛成「中心 + 米制尺寸 + 旋转」，与运行时 PlanParams 一一对应
    plan.center = { lng: params.lng, lat: params.lat };
    plan.widthM = params.widthM;
    plan.heightM = params.heightM;
    plan.rotation = params.rotation;
    delete plan.west;
    delete plan.south;
    delete plan.east;
    delete plan.north;
    applied.push({ kind: 'planParams', id, value: params, replaced: diffs.length > 0 });
  }

  if (conflicts.length) {
    console.error('已存在不同的校准值，默认保留原值。确认要覆盖请显式加 --replace：');
    for (const conflict of conflicts) {
      console.error(`  [${conflict.kind}] ${conflict.id}`);
      for (const diff of conflict.diffs) {
        console.error(`    ${diff.field}: 现值 ${diff.current} -> 新值 ${diff.incoming}`);
      }
    }
    process.exitCode = 1;
    return;
  }

  if (!applied.length) {
    const names = unchanged.map((item) => `${item.kind}:${item.id}`).join('、');
    console.log(`输入与 manifest 现值一致，全部保留原值，无需改动。${names ? `（${names}）` : ''}`);
    return;
  }

  if (!DRY_RUN) {
    const tmp = `${MANIFEST_PATH}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, MANIFEST_PATH);
  }

  console.log(`${DRY_RUN ? '[dry-run] 将写入' : '已写入'} ${MANIFEST_PATH}`);
  for (const item of applied) {
    const value = Object.entries(item.value)
      .map(([key, num]) => `${key}=${num}`)
      .join(' ');
    console.log(`  [${item.kind}] ${item.id}: ${value}${item.replaced ? '（覆盖已有值）' : ''}`);
  }
  console.log('下一步：提交 manifest.json 并重新构建/部署，所有设备将使用同一份固化参数。');
  console.log('若服务端已保存同 id 的校准，需清除或同步服务端记录（服务端优先级高于 manifest）。');
}

try {
  main();
} catch (error) {
  console.error(`失败：${error.message}`);
  process.exitCode = 1;
}
