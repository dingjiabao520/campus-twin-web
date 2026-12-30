/**
 * 一期总平面栅格叠加层。
 * v6：以卫星影像中 12 处已建成建筑（宿舍排楼 8 栋、B-3/B-4 院落 2 栋、中部教学组团 2 栋）为锚点，
 * 求整体最优平移＋旋转＋比例（s=0.98953，θ=−0.304°，中心平移约 8.3 m），重采样后烘焙进栅格；
 * 矩形范围、输出尺寸与 m/px 保持不变，红线范围外透明。
 * 参数与残差见 public/data/plan-phase1.json 的 registration 段。
 */
import { withBase } from './base';

export const PLAN_OVERLAY = {
  /** 桌面端：压缩后的 WebP，画质与 PNG 基本一致，体积约为原来的 7% */
  url: withBase('/data/plan-phase1.webp?v=6'),
  /** 移动端：降采样到 1400px 宽，进一步减少下载与解码时间 */
  urlMobile: withBase('/data/plan-phase1-mobile.webp?v=6'),
  west: 113.34485725176705,
  south: 34.704814020026376,
  east: 113.35664698028194,
  north: 34.713950009792214,
  width: 2452,
  height: 2304,
  widthMobile: 1400,
  heightMobile: 1315,
  credit: '一期总平面 · 校方提供',
  /** 默认不透明度：既能看清楼位，又不压住卫星影像 */
  defaultAlpha: 0.55,
} as const;
