import type {
  SemanticComponentFile,
  SemanticRegistry,
  SemanticTopology,
} from './types';

import { withBase } from '../config/base';

const REGISTRY_URL = withBase('/data/semantic/registry.json');
const TOPOLOGY_URL = withBase('/data/semantic/topology.json');
const COMPONENT_URL = (modelKey: string): string => withBase(`/data/semantic/components/${modelKey}.json`);

export interface SemanticBaseplate {
  registry: SemanticRegistry;
  topology: SemanticTopology;
  componentFiles: Map<string, Promise<SemanticComponentFile>>;
  loadComponents(modelKey: string): Promise<SemanticComponentFile>;
}

let baseplatePromise: Promise<SemanticBaseplate> | null = null;

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status} @ ${url}`);
  return (await res.json()) as T;
}

export function loadSemanticBaseplate(): Promise<SemanticBaseplate> {
  if (baseplatePromise) return baseplatePromise;
  baseplatePromise = Promise.all([
    fetchJson<SemanticRegistry>(REGISTRY_URL),
    fetchJson<SemanticTopology>(TOPOLOGY_URL),
  ])
    .then(([registry, topology]) => {
      if (registry.schema !== 'wsh.semantic.registry.v1') {
        throw new Error(`语义注册表 schema 不匹配：${registry.schema}`);
      }
      const componentFiles = new Map<string, Promise<SemanticComponentFile>>();
      const loadComponents = (modelKey: string): Promise<SemanticComponentFile> => {
        const cached = componentFiles.get(modelKey);
        if (cached) return cached;
        const job = fetchJson<SemanticComponentFile>(COMPONENT_URL(modelKey)).catch((error) => {
          componentFiles.delete(modelKey);
          throw error;
        });
        componentFiles.set(modelKey, job);
        return job;
      };
      return { registry, topology, componentFiles, loadComponents };
    })
    .catch((error) => {
      baseplatePromise = null;
      throw error;
    });
  return baseplatePromise;
}

/** 供无头验证/调试读取当前语义底板版本信息。 */
export async function semanticBaseplateInfo(): Promise<{
  ok: boolean;
  version?: string;
  publishedAt?: string;
  schema?: string;
  codingScheme?: string;
  stats?: Record<string, number>;
  error?: string;
}> {
  try {
    const bp = await loadSemanticBaseplate();
    return {
      ok: true,
      version: bp.registry.version,
      publishedAt: bp.registry.publishedAt,
      schema: bp.registry.schema,
      codingScheme: bp.registry.codingScheme.id,
      stats: bp.registry.stats,
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}
