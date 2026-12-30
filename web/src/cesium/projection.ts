import { Cartesian3, Math as CesiumMath, Matrix4, Transforms } from 'cesium';
import type { CampusOrigin } from '../config/manifest';

/**
 * 校园局部坐标系（X 东 / Y 北 / Z 天，单位米）与地理坐标的转换。
 * 正式接入时，origin 与 heading 由校方测绘基准给出，页面无需改动。
 */
export class CampusFrame {
  readonly enu: Matrix4;

  constructor(readonly origin: CampusOrigin) {
    this.enu = Transforms.eastNorthUpToFixedFrame(
      Cartesian3.fromDegrees(origin.lng, origin.lat, origin.height)
    );
  }

  /** 局部坐标 + 相对原点的高度 → 世界坐标 */
  point(x: number, y: number, z = 0): Cartesian3 {
    return Matrix4.multiplyByPoint(this.enu, new Cartesian3(x, y, z), new Cartesian3());
  }

  /** 局部坐标 → 经纬度（用于实体绘制） */
  lngLat(x: number, y: number): [number, number] {
    const metersPerDegLat = 110574;
    const metersPerDegLng = 111320 * Math.cos(CesiumMath.toRadians(this.origin.lat));
    return [this.origin.lng + x / metersPerDegLng, this.origin.lat + y / metersPerDegLat];
  }

  lngLatHeight(x: number, y: number, z: number): [number, number, number] {
    const [lng, lat] = this.lngLat(x, y);
    return [lng, lat, this.origin.height + z];
  }
}
