/* 计算 BIM 分块模型合并后的真实包围盒（含节点矩阵），输出到 manifest 用 */
const fs = require('node:fs');
const path = require('node:path');

const dir = path.resolve(__dirname, '../public/models/B01');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.gltf'));

const min = [Infinity, Infinity, Infinity];
const max = [-Infinity, -Infinity, -Infinity];

function multiply(a, b) {
  const out = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function transform(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

for (const file of files) {
  const gltf = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
  const accessors = gltf.accessors || [];
  const nodes = gltf.nodes || [];
  const meshes = gltf.meshes || [];

  const walk = (index, parent) => {
    const node = nodes[index];
    if (!node) return;
    let local = node.matrix ? node.matrix : I.slice();
    if (node.translation) {
      local = multiply(local, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, node.translation[0], node.translation[1], node.translation[2], 1]);
    }
    const world = multiply(parent, local);
    if (node.mesh != null) {
      for (const prim of meshes[node.mesh].primitives || []) {
        const acc = accessors[prim.attributes?.POSITION];
        if (!acc?.min) continue;
        for (let i = 0; i < 8; i++) {
          const corner = [
            i & 1 ? acc.max[0] : acc.min[0],
            i & 2 ? acc.max[1] : acc.min[1],
            i & 4 ? acc.max[2] : acc.min[2],
          ];
          const w = transform(world, corner);
          for (let k = 0; k < 3; k++) {
            min[k] = Math.min(min[k], w[k]);
            max[k] = Math.max(max[k], w[k]);
          }
        }
      }
    }
    for (const child of node.children || []) walk(child, world);
  };

  for (const root of gltf.scenes?.[0]?.nodes || []) walk(root, I);
}

const size = max.map((v, i) => v - min[i]);
console.log(
  JSON.stringify(
    {
      min: min.map((v) => +v.toFixed(3)),
      max: max.map((v) => +v.toFixed(3)),
      size: size.map((v) => +v.toFixed(3)),
    },
    null,
    2
  )
);
