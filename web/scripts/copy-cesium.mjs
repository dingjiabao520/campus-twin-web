import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = resolve(root, 'node_modules/cesium/Build/Cesium');
const dest = resolve(root, 'public/cesium');

if (!existsSync(src)) {
  console.error('[copy-cesium] 未找到 cesium 构建产物，请先 npm install');
  process.exit(1);
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });

// 本项目禁用了全部默认控件与天空盒，以下资源不会被任何代码引用，剔除以控制产物体积：
// maki（PinBuilder 图标）、SkyBox（skyBox: false）、NaturalEarthII（未使用离线底图）、
// NavigationHelp / ImageryProviders（对应控件已关闭）
const EXCLUDED = [
  'Assets/Textures/maki',
  'Assets/Textures/SkyBox',
  'Assets/Textures/NaturalEarthII',
  'Widgets/Images/NavigationHelp',
  'Widgets/Images/ImageryProviders',
];

for (const dir of ['Assets', 'Widgets', 'Workers', 'ThirdParty']) {
  cpSync(resolve(src, dir), resolve(dest, dir), {
    recursive: true,
    filter: (from) => {
      const rel = from.slice(src.length + 1).replace(/\\/g, '/');
      return !EXCLUDED.some((e) => rel === e || rel.startsWith(`${e}/`));
    },
  });
}

console.log('[copy-cesium] 已复制 Cesium 静态资源到 public/cesium（已剔除未使用贴图与图标）');
