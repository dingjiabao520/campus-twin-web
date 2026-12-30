import { CustomHeightmapTerrainProvider, GeographicTilingScheme, type Viewer } from 'cesium';
import { withBase } from '../config/base';

/**
 * 校园地形。
 *
 * 数据由总图标高（EPSG:4526）+ SRTM 形态融合生成，见
 * work/campus-plan/build_dem_v2.py，产物为 public/data/campus-dem.json + campus-dem.<hash>.bin。
 *
 * 场景里模型、图纸、标签仍然只用「相对锚点」的本地坐标，因此统一加一个基准高程：
 * 地形场坪高程（platform）。这样所有已校准的位姿数据一行都不用改，
 * 高程基准也从椭球面 0m 变成真实海拔。
 */

export interface CampusDemMeta {
  /** 二进制文件名（带内容哈希，可直接长缓存） */
  bin: string;
  west: number;
  south: number;
  east: number;
  north: number;
  width: number;
  height: number;
  /** 高程缩放：原始 int16 × scale = 米 */
  scale: number;
  /** 场平高程（米），场景资产统一抬到这个高度 */
  platform: number;
  stats?: { min: number; max: number };
  source?: string;
  note?: string;
}

export interface CampusTerrainHandle {
  meta: CampusDemMeta;
  /** 经纬度 → 地形高程（米），超出 DEM 范围时钳制到边缘，保证不出现断崖 */
  heightAt(lng: number, lat: number): number;
}

/** 场景资产相对高程基准（未接入地形时为 0，保持原平面行为） */
let baseElevation = 0;

export function terrainBaseElevation(): number {
  return baseElevation;
}

/** 地形高程网格采样：与 build_dem_v2.py 的输出布局一致（行 0 = 北） */
function createSampler(meta: CampusDemMeta, data: Int16Array): (lng: number, lat: number) => number {
  const { west, south, east, north, width, height, scale } = meta;
  const spanLng = Math.max(1e-9, east - west);
  const spanLat = Math.max(1e-9, north - south);
  return (lng: number, lat: number): number => {
    const fx = Math.min(Math.max(((lng - west) / spanLng) * (width - 1), 0), width - 1.001);
    const fy = Math.min(Math.max(((north - lat) / spanLat) * (height - 1), 0), height - 1.001);
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const tx = fx - ix;
    const ty = fy - iy;
    const i00 = iy * width + ix;
    const h00 = data[i00] * scale;
    const h10 = data[i00 + 1] * scale;
    const h01 = data[i00 + width] * scale;
    const h11 = data[i00 + width + 1] * scale;
    return (h00 * (1 - tx) + h10 * tx) * (1 - ty) + (h01 * (1 - tx) + h11 * tx) * ty;
  };
}

/**
 * 安装地形。失败时安静回退为原来的平面场景（baseElevation 保持 0），
 * 不阻塞首屏，也不影响生产构建。
 */
export async function installCampusTerrain(viewer: Viewer): Promise<CampusTerrainHandle | null> {
  const metaUrl = withBase('/data/campus-dem.json');
  try {
    // 带时间戳请求 meta：DEM 随地形模型重建替换（bin 名带内容哈希），避免任何一层缓存命中旧 meta
    const metaRes = await fetch(`${metaUrl}?t=${Date.now()}`, { cache: 'no-store' });
    if (!metaRes.ok) throw new Error(`meta ${metaRes.status}`);
    const meta = (await metaRes.json()) as CampusDemMeta;
    const binRes = await fetch(withBase(`/data/${meta.bin}`), { cache: 'force-cache' });
    if (!binRes.ok) throw new Error(`bin ${binRes.status}`);
    const buffer = await binRes.arrayBuffer();
    const expected = meta.width * meta.height * 2;
    if (buffer.byteLength !== expected) {
      throw new Error(`DEM 尺寸不符: ${buffer.byteLength} != ${expected}`);
    }
    const data = new Int16Array(buffer);
    const sample = createSampler(meta, data);

    const tilingScheme = new GeographicTilingScheme();
    const dim = 65;
    const provider = new CustomHeightmapTerrainProvider({
      width: dim,
      height: dim,
      tilingScheme,
      callback: (x, y, level) => {
        const rect = tilingScheme.tileXYToRectangle(x, y, level);
        const out = new Float32Array(dim * dim);
        // tileXYToRectangle 返回弧度，campus-dem.json 的经纬度范围是十进制度，需换算后再采样
        const toDeg = 180 / Math.PI;
        const west = rect.west * toDeg;
        const south = rect.south * toDeg;
        const east = rect.east * toDeg;
        const north = rect.north * toDeg;
        const dLng = (east - west) / (dim - 1);
        const dLat = (north - south) / (dim - 1);
        let i = 0;
        // HeightmapTerrainData 约定：行 0 在北，列 0 在西
        for (let row = 0; row < dim; row += 1) {
          const lat = north - dLat * row;
          for (let col = 0; col < dim; col += 1) {
            out[i] = sample(west + dLng * col, lat);
            i += 1;
          }
        }
        return out;
      },
    });

    viewer.terrainProvider = provider;
    viewer.scene.globe.depthTestAgainstTerrain = true;
    baseElevation = Number.isFinite(meta.platform) ? meta.platform : 0;
    viewer.scene.requestRender();
    return { meta, heightAt: sample };
  } catch (err) {
    console.warn('[terrain] 地形加载失败，回退平面场景:', err);
    baseElevation = 0;
    return null;
  }
}
