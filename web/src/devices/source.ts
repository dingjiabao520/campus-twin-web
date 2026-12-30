import type { DeviceDataset } from './types';
import { withBase } from '../config/base';

/**
 * 可插拔设备数据源。
 *
 * - HttpDeviceSource：走现有后端 /api/devices（校方台账接入后由后端统一提供）
 * - StaticDeviceSource：随包静态 JSON，离线 / 未部署后端时兜底
 * - 新增真实台账只需再实现一个 DeviceSource（同一 load() 契约），页面零改动。
 */
export interface DeviceSource {
  readonly id: string;
  load(): Promise<DeviceDataset>;
}

const API_BASE = String(import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '');
const TIMEOUT = 6000;

function isDataset(value: unknown): value is DeviceDataset {
  const data = value as DeviceDataset | null;
  return Boolean(data && Array.isArray(data.devices) && Array.isArray(data.buildings));
}

async function fetchDataset(url: string): Promise<DeviceDataset> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), TIMEOUT);
  try {
    const res = await fetch(url, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`${url} ${res.status}`);
    const json = (await res.json()) as unknown;
    if (!isDataset(json)) throw new Error(`${url} 数据结构不符合 campus.devices.v1`);
    return json;
  } finally {
    window.clearTimeout(timer);
  }
}

export class HttpDeviceSource implements DeviceSource {
  readonly id = 'api';
  async load(): Promise<DeviceDataset> {
    return fetchDataset(`${API_BASE}/api/devices`);
  }
}

export class StaticDeviceSource implements DeviceSource {
  readonly id = 'static';
  async load(): Promise<DeviceDataset> {
    return fetchDataset(withBase('/data/devices.json'));
  }
}

/** 依次尝试，用第一个成功的数据源 */
export class FallbackDeviceSource implements DeviceSource {
  readonly id: string;
  constructor(private readonly sources: DeviceSource[]) {
    this.id = sources.map((source) => source.id).join('>');
  }
  async load(): Promise<DeviceDataset> {
    let lastError: unknown = null;
    for (const source of this.sources) {
      try {
        return await source.load();
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error('没有可用的设备数据源');
  }
}

export function createDeviceSource(): DeviceSource {
  const mode = String(import.meta.env.VITE_DEVICE_SOURCE ?? '').trim();
  if (mode === 'static') return new StaticDeviceSource();
  if (mode === 'api') return new HttpDeviceSource();
  return new FallbackDeviceSource([new HttpDeviceSource(), new StaticDeviceSource()]);
}
