import { Cartesian3, Math as CesiumMath, Matrix3, Matrix4, Model, Transforms } from 'cesium';
import { terrainBaseElevation } from '../terrain';
import type { ModelPose } from './pose';

export interface GlbLayerHandle {
  model: Model;
  /** 模型包围球半径（未乘 scale，米），场景手柄据此绘制选中框 */
  localRadius: number;
  setVisible(visible: boolean): void;
  setOpacity(alpha: number): void;
  /** 选中态描边：silhouette 只影响渲染，不参与拾取 */
  setHighlight(on: boolean): void;
  /** 实时调整位姿：只重算 modelMatrix 与 scale，不重载模型 */
  applyPose(pose: ModelPose): void;
  /** 逐节点显隐（glTF node name）；节点不存在时返回 false */
  setNodeVisible(name: string, visible: boolean): boolean;
  /** 合批模型：按 glTF 节点名批量高亮（构件级高亮） */
  highlightComponents?(names: string[]): boolean;
  /** 合批模型：清除构件级高亮 */
  clearComponentHighlight?(): void;
  /** 合批模型：聚焦——仅突出 names 对应构件，其余构件按 dimOpacity 作为不透明度渲染（默认 0.9 即 90% 不透明） */
  focusComponents?(names: string[], dimOpacity?: number): boolean;
  /** 合批模型：当前聚焦状态（用于验证其余构件不透明度与高亮数量） */
  getComponentFocus?(): {
    active: boolean;
    total: number;
    focusCount: number;
    dimmedCount: number;
    dimOpacity: number;
  };
  /** 合批模型：取消聚焦，恢复整栋正常透明度与高亮状态 */
  clearComponentFocus?(): void;
  /** 合批模型：构件局部几何中心（米），用于方位判断 */
  getComponentCenter?(name: string): [number, number, number] | null;
  /** 合批模型：构件中心的世界坐标（设备上图挂构件用） */
  getComponentWorldPosition?(name: string): Cartesian3 | null;
  /** 合批模型：模型局部坐标 → 世界坐标（房间/楼层锚点用） */
  localToWorld?(local: [number, number, number]): Cartesian3;
  /** 合批模型：把镜头定位到这些构件的联合包围盒 */
  locateComponents?(
    names: string[],
    options?: { pitch?: number; minRange?: number; raiseAboveRoof?: boolean }
  ): boolean;
  /** 合批模型：真实网格包围盒的 8 个世界坐标角点（按 IFC 几何，非占位框） */
  getWorldCorners?(): Cartesian3[] | null;
  /** 合批模型：局部包围盒顶面中心（世界坐标），offset 为离顶面高度，用于名称标签 */
  getTopCenter?(offset: number): Cartesian3 | null;
}

/** glb 的模型矩阵：ENU 锚点 × 离地高度 × 绕竖轴旋转（scale 由 model.scale 承担） */
export function modelMatrixFor(pose: ModelPose): Matrix4 {
  // 地形场坪高程作为统一基准：位姿里的 heightOffset 仍是相对地面的偏移
  const enu = Transforms.eastNorthUpToFixedFrame(
    Cartesian3.fromDegrees(pose.lng, pose.lat, terrainBaseElevation())
  );
  const yaw = Matrix4.fromRotationTranslation(
    Matrix3.fromRotationZ(pose.rotation * CesiumMath.RADIANS_PER_DEGREE)
  );
  const offset = Matrix4.fromTranslation(new Cartesian3(0, 0, pose.heightOffset));
  return Matrix4.multiply(enu, Matrix4.multiply(offset, yaw, new Matrix4()), new Matrix4());
}


