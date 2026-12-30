import {
  Cartesian3,
  Color,
  CustomDataSource,
  PolygonHierarchy,
  type Entity,
  type Viewer,
} from 'cesium';
import { BUILDINGS, GREENS, ROADS, WATER } from '../../data/campusPlan';
import type { CampusFrame } from '../projection';

export type LayerKey = 'building' | 'bim' | 'road' | 'green';

export interface CampusLayerHandle {
  sources: Record<LayerKey, CustomDataSource>;
  setHover(code: string | null): void;
  entityByCode: Map<string, Entity>;
  setActive(code: string | null): void;
  counts: Record<LayerKey, number>;
}

const BASE = 0.2;
const ACCENT = Color.fromCssColorString('#00e5ff');

function rectPolygon(frame: CampusFrame, x0: number, y0: number, x1: number, y1: number): Cartesian3[] {
  const pts: Array<[number, number]> = [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ];
  return pts.map(([x, y]) => {
    const [lng, lat, h] = frame.lngLatHeight(x, y, 0);
    return Cartesian3.fromDegrees(lng, lat, h);
  });
}

export function buildCampus(viewer: Viewer, frame: CampusFrame): CampusLayerHandle {
  const sources = {
    building: new CustomDataSource('building'),
    bim: new CustomDataSource('bim'),
    road: new CustomDataSource('road'),
    green: new CustomDataSource('green'),
  };

  const counts: Record<LayerKey, number> = { building: 0, bim: 0, road: 0, green: 0 };

  // 一期总平面栅格已铺在地表，不再叠加压暗底板，避免遮挡图纸

  // 绿地与水系
  for (const g of GREENS) {
    const positions = g.polygon.map(([x, y]) => {
      const [lng, lat, h] = frame.lngLatHeight(x, y, BASE + 0.1);
      return Cartesian3.fromDegrees(lng, lat, h);
    });
    sources.green.entities.add({
      id: `green-${g.name}`,
      polygon: {
        hierarchy: new PolygonHierarchy(positions),
        material: Color.fromCssColorString('#1f8f6f').withAlpha(0.2),
        outline: true,
        outlineColor: Color.fromCssColorString('#22d3a6').withAlpha(0.25),
      },
    });
    counts.green++;
  }

  for (const w of WATER) {
    const positions = w.polygon.map(([x, y]) => {
      const [lng, lat, h] = frame.lngLatHeight(x, y, BASE + 0.12);
      return Cartesian3.fromDegrees(lng, lat, h);
    });
    sources.green.entities.add({
      id: `water-${w.name}`,
      polygon: {
        hierarchy: new PolygonHierarchy(positions),
        material: Color.fromCssColorString('#1a6f96').withAlpha(0.35),
        outline: true,
        outlineColor: ACCENT.withAlpha(0.2),
      },
    });
    counts.green++;
  }

  // 道路
  for (const road of ROADS) {
    const positions = road.points.map(([x, y]) => {
      const [lng, lat, h] = frame.lngLatHeight(x, y, BASE + 0.2);
      return Cartesian3.fromDegrees(lng, lat, h);
    });
    sources.road.entities.add({
      id: `road-${road.name}`,
      polyline: {
        positions,
        width: Math.max(3, road.width * 0.42),
        material: Color.fromCssColorString('#39627d').withAlpha(0.55),
        clampToGround: false,
      },
    });
    counts.road++;
  }

  // 建筑体块（B01 由 BIM 精模呈现，这里不画体块）
  // 名称标签统一由独立的模型标签层绘制，贴在地块上的旧 label 已移除
  const entityByCode = new Map<string, Entity>();
  for (const b of BUILDINGS) {
    if (b.code !== 'B01') {
      const polygonPositions = rectPolygon(frame, b.x0, b.y0, b.x1, b.y1);
      const entity = sources.building.entities.add({
        id: b.code,
        name: b.name,
        polygon: {
          hierarchy: new PolygonHierarchy(polygonPositions),
          height: frame.origin.height,
          extrudedHeight: frame.origin.height + b.height,
          material: Color.fromCssColorString(b.color).withAlpha(0.9),
          outline: true,
          outlineColor: ACCENT.withAlpha(0.28),
        },
      });
      entityByCode.set(b.code, entity);
      counts.building++;
    }
  }

  for (const key of Object.keys(sources) as LayerKey[]) {
    if (key === 'bim') continue;
    void viewer.dataSources.add(sources[key]);
  }

  let hovered: string | null = null;

  const setHover = (code: string | null) => {
    if (code === hovered) return;
    if (hovered) {
      const prev = entityByCode.get(hovered);
      const plan = BUILDINGS.find((b) => b.code === hovered);
      if (prev?.polygon && plan) {
        prev.polygon.material = Color.fromCssColorString(plan.color).withAlpha(0.9) as never;
        prev.polygon.outlineColor = ACCENT.withAlpha(0.28) as never;
      }
      hovered = null;
    }
    if (code) {
      const entity = entityByCode.get(code);
      if (entity?.polygon) {
        entity.polygon.material = Color.fromCssColorString('#1f9ec4').withAlpha(0.95) as never;
        entity.polygon.outlineColor = ACCENT.withAlpha(0.9) as never;
        hovered = code;
      }
    }
    viewer.scene.requestRender();
  };

  const setActive = (code: string | null) => {
    entityByCode.forEach((entity, key) => {
      const plan = BUILDINGS.find((b) => b.code === key);
      if (!entity.polygon || !plan) return;
      const active = key === code;
      entity.polygon.material = Color.fromCssColorString(active ? '#2fa8cf' : plan.color).withAlpha(active ? 0.98 : 0.9) as never;
      entity.polygon.outlineColor = ACCENT.withAlpha(active ? 0.95 : 0.28) as never;
    });
    viewer.scene.requestRender();
  };

  return {
    sources,
    setHover,
    setActive,
    entityByCode,
    counts,
  };
}
