import {
  Cartesian3,
  Color,
  ColorMaterialProperty,
  ConstantPositionProperty,
  ConstantProperty,
  Matrix3,
  Matrix4,
  Quaternion,
  type Entity,
  type Viewer,
} from 'cesium';
import type { ModelLayer } from '../../config/manifest';
import type { ModelPose } from './pose';
import { modelMatrixFor } from './suLayer';

const FILL_COLOR = Color.fromCssColorString('#0b6f96');
const EDGE_COLOR = Color.fromCssColorString('#7be9ff');
const FILL_ALPHA = 0.16;
const EDGE_ALPHA = 0.5;

interface GhostRecord {
  id: string;
  layer: ModelLayer;
  entity: Entity;
  fillColor: ConstantProperty;
  edge: ConstantProperty;
  baseOpacity: number;
  targetVisible: boolean;
  phase: 'ghost' | 'fading' | 'done';
  alpha: number;
}

interface GhostTransform {
  position: Cartesian3;
  orientation: Quaternion;
  dimensions: Cartesian3;
}

export interface MassingGhosts {
  /** 按图层真实位姿与尺寸创建蓝图体块（已存在则跳过） */
  ensure(layer: ModelLayer, pose: ModelPose): boolean;
  setVisible(id: string, visible: boolean): void;
  setOpacity(id: string, opacity: number): void;
  applyPose(id: string, pose: ModelPose): void;
  /** 淡出占位并通知真实模型淡入进度（0→1），完成后移除占位实体 */
  reveal(ids: string[], durationMs: number, onProgress?: (t: number) => void, onDone?: () => void): void;
  /** 模型加载失败时淡出占位，避免留下误导性的空壳 */
  discard(ids: string[], durationMs?: number): void;
  has(id: string): boolean;
  destroy(): void;
}

function transformOf(layer: ModelLayer, pose: ModelPose): GhostTransform | null {
  if (!layer.size || !layer.origin) return null;
  const { length, width, height } = layer.size;
  if (!(length > 0 && width > 0 && height > 0)) return null;
  const scale = pose.scale > 0 ? pose.scale : 1;
  const base = modelMatrixFor(pose);
  // 模型锚点位于底面中心：体块中心沿本地 Z 抬升半个高度
  const position = Matrix4.multiplyByPoint(
    base,
    new Cartesian3(0, 0, (height * scale) / 2),
    new Cartesian3()
  );
  const rotation = Matrix4.getMatrix3(base, new Matrix3());
  return {
    position,
    orientation: Quaternion.fromRotationMatrix(rotation),
    dimensions: new Cartesian3(length * scale, width * scale, height * scale),
  };
}

const easeOutCubic = (t: number): number => 1 - Math.pow(1 - t, 3);

export function createMassingGhosts(viewer: Viewer): MassingGhosts {
  const records = new Map<string, GhostRecord>();
  const cancelers = new Set<() => void>();

  const paint = (rec: GhostRecord): void => {
    const alpha = Math.max(0, Math.min(1, rec.alpha));
    const opacity = Math.max(0, Math.min(1, rec.baseOpacity));
    rec.fillColor.setValue(FILL_COLOR.withAlpha(FILL_ALPHA * opacity * alpha));
    rec.edge.setValue(EDGE_COLOR.withAlpha(EDGE_ALPHA * Math.min(1, opacity + 0.15) * alpha));
    rec.entity.show = rec.targetVisible && alpha > 0.001;
  };

  const remove = (rec: GhostRecord): void => {
    rec.phase = 'done';
    rec.entity.show = false;
    viewer.entities.remove(rec.entity);
    records.delete(rec.id);
  };

  const animate = (
    ids: string[],
    durationMs: number,
    onProgress?: (t: number) => void,
    onDone?: () => void
  ): void => {
    const active = ids
      .map((id) => records.get(id))
      .filter((rec): rec is GhostRecord => Boolean(rec) && rec!.phase === 'ghost');
    for (const rec of active) {
      rec.phase = 'fading';
      rec.alpha = 1;
    }
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
    };
    cancelers.add(cancel);
    const finish = () => {
      cancelers.delete(cancel);
      for (const rec of active) remove(rec);
      viewer.scene.requestRender();
      onDone?.();
    };
    if (durationMs <= 0) {
      for (const rec of active) {
        rec.alpha = 0;
        paint(rec);
      }
      finish();
      return;
    }
    const start = performance.now();
    const step = (now: number) => {
      if (cancelled) return;
      const raw = Math.min(1, (now - start) / durationMs);
      const eased = easeOutCubic(raw);
      for (const rec of active) {
        rec.alpha = 1 - eased;
        paint(rec);
      }
      viewer.scene.requestRender();
      onProgress?.(eased);
      if (raw < 1) requestAnimationFrame(step);
      else finish();
    };
    requestAnimationFrame(step);
  };

  return {
    ensure(layer, pose) {
      if (records.has(layer.id)) return true;
      const transform = transformOf(layer, pose);
      if (!transform) return false;
      const baseOpacity = layer.opacity ?? 1;
      const fillColor = new ConstantProperty(FILL_COLOR.withAlpha(FILL_ALPHA * baseOpacity));
      const fill = new ColorMaterialProperty(fillColor);
      const edge = new ConstantProperty(EDGE_COLOR.withAlpha(EDGE_ALPHA * Math.min(1, baseOpacity + 0.15)));
      const entity = viewer.entities.add({
        id: `ghost-${layer.id}`,
        show: layer.enabled !== false,
        position: transform.position,
        orientation: transform.orientation,
        box: {
          dimensions: transform.dimensions,
          material: fill,
          outline: true,
          outlineColor: edge,
        },
      });
      records.set(layer.id, {
        id: layer.id,
        layer,
        entity,
        fillColor,
        edge,
        baseOpacity,
        targetVisible: layer.enabled !== false,
        phase: 'ghost',
        alpha: 1,
      });
      viewer.scene.requestRender();
      return true;
    },

    setVisible(id, visible) {
      const rec = records.get(id);
      if (!rec) return;
      rec.targetVisible = visible;
      paint(rec);
      viewer.scene.requestRender();
    },

    setOpacity(id, opacity) {
      const rec = records.get(id);
      if (!rec) return;
      rec.baseOpacity = Math.max(0, Math.min(1, opacity));
      paint(rec);
      viewer.scene.requestRender();
    },

    applyPose(id, pose) {
      const rec = records.get(id);
      if (!rec) return;
      const transform = transformOf(rec.layer, pose);
      if (!transform) return;
      rec.entity.position = new ConstantPositionProperty(transform.position);
      rec.entity.orientation = new ConstantProperty(transform.orientation);
      if (rec.entity.box) rec.entity.box.dimensions = new ConstantProperty(transform.dimensions);
      viewer.scene.requestRender();
    },

    reveal(ids, durationMs, onProgress, onDone) {
      animate(ids, durationMs, onProgress, onDone);
    },

    discard(ids, durationMs = 280) {
      animate(ids, durationMs);
    },

    has(id) {
      return records.has(id);
    },

    destroy() {
      for (const cancel of cancelers) cancel();
      cancelers.clear();
      for (const rec of [...records.values()]) remove(rec);
      viewer.scene.requestRender();
    },
  };
}
