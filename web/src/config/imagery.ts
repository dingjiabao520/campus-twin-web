export type ImagerySourceKey = 'tianditu' | 'esri';

export interface ImageryConfig {
  tiandituKey: string | null;
}

/**
 * 影像源配置：天地图 Key 只从环境变量 `VITE_TIANDITU_KEY` 读取（见 web/.env），
 * 不在代码里硬编码。缺失时返回 null，由影像控制器自动回退 Esri。
 */
export function loadImageryConfig(): ImageryConfig {
  const raw = (import.meta.env.VITE_TIANDITU_KEY as string | undefined)?.trim();
  return { tiandituKey: raw ? raw : null };
}
