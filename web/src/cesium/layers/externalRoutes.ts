import {
  Cartesian2,
  Cartesian3,
  Color,
  CustomDataSource,
  HeightReference,
  LabelStyle,
  type Viewer,
} from 'cesium';
import { withBase } from '../../config/base';

const ROUTES_URL = withBase('/data/gis/tdt-external-routes.geojson');
const ROUTE_LINE_COLOR = Color.fromCssColorString('#ffb347').withAlpha(0.95);
const ROUTE_CASING_COLOR = Color.fromCssColorString('#06131f').withAlpha(0.72);
const LABEL_BG_COLOR = Color.fromCssColorString('#06131f').withAlpha(0.78);

interface RouteFeature {
  properties?: {
    id?: string;
    name?: string;
    from?: string;
    to?: string;
    distanceKm?: number;
    durationMin?: number;
  };
  geometry?: {
    type?: string;
    coordinates?: unknown;
  };
}

export interface ExternalRouteBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

export interface ExternalRoutesLayer {
  readonly dataSource: CustomDataSource;
  isVisible(): boolean;
  isLoaded(): boolean;
  /** 路线折线的外接矩形（供相机取景用），未加载时为 null */
  getBounds(): ExternalRouteBounds | null;
  /** 打开时按需拉取 GeoJSON；返回 false 表示数据加载失败（HUD 需回退开关） */
  setVisible(visible: boolean): Promise<boolean>;
}

/**
 * 校区对外通道图层：读取天地图驾车规划生成的 tdt-external-routes.geojson。
 * 仅作地理上下文（status=inferred），不修改 manifest、模型位姿与既有缓存。
 */
export function createExternalRoutesLayer(viewer: Viewer): ExternalRoutesLayer {
  const dataSource = new CustomDataSource('external-routes');
  dataSource.show = false;
  const added = viewer.dataSources.add(dataSource);

  let loaded = false;
  let visible = false;
  let loadPromise: Promise<boolean> | null = null;
  let bounds: ExternalRouteBounds | null = null;

  const expandBounds = (coords: [number, number][]) => {
    for (const [lng, lat] of coords) {
      if (!bounds) bounds = { west: lng, east: lng, south: lat, north: lat };
      else {
        bounds.west = Math.min(bounds.west, lng);
        bounds.east = Math.max(bounds.east, lng);
        bounds.south = Math.min(bounds.south, lat);
        bounds.north = Math.max(bounds.north, lat);
      }
    }
  };

  const validCoords = (coords: unknown): [number, number][] => {
    if (!Array.isArray(coords)) return [];
    const points: [number, number][] = [];
    for (const item of coords) {
      if (!Array.isArray(item) || item.length < 2) continue;
      const lng = Number(item[0]);
      const lat = Number(item[1]);
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) continue;
      points.push([lng, lat]);
    }
    return points;
  };

  const addRoute = (feature: RouteFeature, index: number) => {
    const coords = validCoords(feature.geometry?.coordinates);
    if (coords.length < 2) return;
    expandBounds(coords);
    const props = feature.properties ?? {};
    const id = String(props.id ?? `route-${index + 1}`);
    const name = String(props.name ?? '对外通道');
    const positions = Cartesian3.fromDegreesArray(coords.flat());

    // 深色描边 + 琥珀主线，保证在浅色卫星影像与总平面叠层上都清晰
    dataSource.entities.add({
      id: `external-${id}-casing`,
      polyline: {
        positions,
        width: 8,
        material: ROUTE_CASING_COLOR,
        clampToGround: true,
        zIndex: 1,
      },
    });
    dataSource.entities.add({
      id: `external-${id}`,
      name,
      polyline: {
        positions,
        width: 4,
        material: ROUTE_LINE_COLOR,
        clampToGround: true,
        zIndex: 2,
      },
    });

    const end = coords[coords.length - 1];
    const start = coords[0];
    const fromText = String(props.from ?? '校区');
    const toText = String(props.to ?? name);
    const distance = Number.isFinite(props.distanceKm) ? `${props.distanceKm} km` : '';
    const duration = Number.isFinite(props.durationMin) ? `${props.durationMin} 分钟` : '';
    const detail = [distance, duration].filter(Boolean).join(' · ');
    // 起点标签放在校区边界附近（相机上限范围内可直接看到），终点标签供远景查看
    dataSource.entities.add({
      id: `external-${id}-start-label`,
      position: Cartesian3.fromDegrees(start[0], start[1]),
      label: {
        text: detail ? `${fromText} → ${toText} · ${detail}` : `${fromText} → ${toText}`,
        font: '12px "Microsoft YaHei", sans-serif',
        fillColor: Color.WHITE,
        outlineColor: Color.fromCssColorString('#06131f'),
        outlineWidth: 2,
        style: LabelStyle.FILL_AND_OUTLINE,
        showBackground: true,
        backgroundColor: LABEL_BG_COLOR,
        backgroundPadding: new Cartesian2(6, 4),
        pixelOffset: new Cartesian2(0, index % 2 === 0 ? -24 : 22),
        heightReference: HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
    dataSource.entities.add({
      id: `external-${id}-label`,
      position: Cartesian3.fromDegrees(end[0], end[1]),
      label: {
        text: detail ? `${toText}\n${detail}` : toText,
        font: '12px "Microsoft YaHei", sans-serif',
        fillColor: Color.WHITE,
        outlineColor: Color.fromCssColorString('#06131f'),
        outlineWidth: 2,
        style: LabelStyle.FILL_AND_OUTLINE,
        showBackground: true,
        backgroundColor: LABEL_BG_COLOR,
        backgroundPadding: new Cartesian2(6, 4),
        pixelOffset: new Cartesian2(0, -18),
        heightReference: HeightReference.CLAMP_TO_GROUND,
        disableDepthTestDistance: Number.POSITIVE_INFINITY,
      },
    });
  };

  const load = async (): Promise<boolean> => {
    try {
      const res = await fetch(ROUTES_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const doc = (await res.json()) as { features?: RouteFeature[] };
      const features = Array.isArray(doc.features) ? doc.features : [];
      features.forEach((feature, index) => addRoute(feature, index));
      loaded = true;
      viewer.scene.requestRender();
      return true;
    } catch {
      return false;
    }
  };

  return {
    dataSource,
    isVisible: () => visible,
    isLoaded: () => loaded,
    getBounds: () => bounds,
    async setVisible(next: boolean): Promise<boolean> {
      visible = next;
      await added;
      if (!next) {
        dataSource.show = false;
        viewer.scene.requestRender();
        return true;
      }
      if (!loaded) {
        if (!loadPromise) {
          loadPromise = load().finally(() => {
            loadPromise = null;
          });
        }
        const ok = await loadPromise;
        if (!ok) {
          visible = false;
          dataSource.show = false;
          viewer.scene.requestRender();
          return false;
        }
      }
      // 等待期间若已被关掉，则保持隐藏
      dataSource.show = visible;
      viewer.scene.requestRender();
      return true;
    },
  };
}
