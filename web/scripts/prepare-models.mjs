/**
 * 把 models-src 下按 gzip 存放的原始 IFC 还原到 public/models（GitHub Actions 构建前执行）。
 *
 * 原始 .ifc 体积过大（最大 103MB，超过 GitHub 单文件 100MB 限制），不纳入 Git；
 * 本地已有 public/models/**\/*.ifc 时跳过，不覆盖本机文件。
 */
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGunzip } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(root, 'models-src');
const DEST = resolve(root, 'public/models');

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return entry.name.endsWith('.ifc.gz') ? [full] : [];
  });
}

let restored = 0;
let skipped = 0;
for (const src of walk(SRC)) {
  const rel = relative(SRC, src).replace(/\.gz$/i, '').replace(/\\/g, '/');
  const out = resolve(DEST, rel);
  if (existsSync(out) && statSync(out).size > 0) {
    skipped += 1;
    continue;
  }
  mkdirSync(dirname(out), { recursive: true });
  await pipeline(createReadStream(src), createGunzip(), createWriteStream(out));
  restored += 1;
  console.log(`[prepare-models] 解压 ${rel} -> ${(statSync(out).size / 1048576).toFixed(1)} MB`);
}
console.log(`[prepare-models] 完成：解压 ${restored} 个，跳过已存在 ${skipped} 个`);
