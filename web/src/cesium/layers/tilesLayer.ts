import {
  Cesium3DTileset,
  Cesium3DTileStyle,
  Matrix4,
  ShadowMode,
  type Viewer,
} from 'cesium';
import type { ModelLayer } from '../../config/manifest';
import { modelMatrixFor } from './suLayer';
import { withBase } from '../../config/base';
import { poseFromLayer, type ModelPose } from './pose';

export interface TilesLayerHandle {
  tileset: Cesium3DTileset;
  /** 未缩放时的场地半径（米），场景手柄据此绘制选中框 */
  localRadius: number;
  setVisible(visible: boolean): void;
  setOpacity(alpha: number): void;
  applyPose(pose: ModelPose): void;
}

/** 3D Tiles 的根变换：ENU × 离地高度 × 旋转 × 缩放 */
function tilesMatrix(pose: ModelPose): Matrix4 {
  return Matrix4.multiply(
    modelMatrixFor(pose),
    Matrix4.fromUniformScale(Math.max(pose.scale, 0.01)),
    new Matrix4()
  );
}

/**
 * 加载倾斜摄影 3D Tiles。
 *
 * 与其他模型图层共用同一套位姿（经纬度 / 旋转 / 缩放 / 离地高度），
 * 因此 manifest 里新增任意 tileset.json 都能直接选中并用场景手柄调整。
 */
/** 当前页面加载的包文件名：作为 tileset.json 的 cache-bust 版本号，模型重建后旧缓存不命中 */
const TILES_BUILD_TAG = (() => {
  try {
    const name = new URL(import.meta.url).pathname.split('/').pop() ?? '';
    return /^index-[A-Za-z0-9_-]+\.js$/.test(name) ? name : '';
  } catch {
    return '';
  }
})();

export async function loadTilesLayer(
  viewer: Viewer,
  layer: ModelLayer,
  pose: ModelPose = poseFromLayer(layer)
): Promise<TilesLayerHandle> {
  if (!layer.origin) throw new Error(`${layer.name} 缺少锚点配置 origin`);

  const opacity = layer.opacity ?? 1;
  const rawUrl = withBase(layer.url!);
  const layerUrl =
    TILES_BUILD_TAG && rawUrl.endsWith('.json')
      ? `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}v=${encodeURIComponent(TILES_BUILD_TAG)}`
      : rawUrl;

  const tileset = await Cesium3DTileset.fromUrl(layerUrl, {
    modelMatrix: tilesMatrix(pose),
    show: true,
    shadows: ShadowMode.DISABLED,
  });
  // 点选时 Cesium3DTileFeature.tileset 可反查到图层 id
  (tileset as unknown as { id?: string }).id = layer.id;

  const applyOpacity = (alpha: number) => {
    tileset.style = new Cesium3DTileStyle({
      color: `rgba(255, 255, 255, ${Math.min(1, Math.max(0, alpha))})`,
    });
  };
  applyOpacity(opacity);

  viewer.scene.primitives.add(tileset);
  viewer.scene.requestRender();

  let localRadius = layer.size
    ? Math.max(layer.size.length, layer.size.width) / 2
    : 25;
  try {
    const radius = tileset.boundingSphere.radius / Math.max(pose.scale, 0.01);
    if (Number.isFinite(radius) && radius > 0) localRadius = radius;
  } catch {
    // 包围球要等首帧后才有值，先用手柄可用的保守尺寸
  }

  return {
    tileset,
    localRadius,
    setVisible(visible: boolean) {
      tileset.show = visible;
      viewer.scene.requestRender();
    },
    setOpacity(alpha: number) {
      applyOpacity(alpha);
      viewer.scene.requestRender();
    },
    applyPose(next: ModelPose) {
      tileset.modelMatrix = tilesMatrix(next);
      viewer.scene.requestRender();
    },
  };
}
