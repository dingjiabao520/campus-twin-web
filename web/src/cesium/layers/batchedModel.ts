import {
  Appearance,
  BlendingState,
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  ComponentDatatype,
  Geometry,
  GeometryAttribute,
  GeometryInstance,
  Math as CesiumMath,
  Matrix4,
  PixelDatatype,
  PixelFormat,
  Primitive,
  PrimitiveType,
  ShadowMode,
  type Viewer,
} from 'cesium';
import type { ModelLayer } from '../../config/manifest';
import { modelMatrixFor, type GlbLayerHandle } from './suLayer';
import { withBase } from '../../config/base';
import type { ModelPose } from './pose';
import { flyToBox } from '../flyToBox';
import { loadIfcMeshData } from './ifcLoader';

/**
 * 合批 IFC 模型（单 draw call）。
 *
 * 背景：IFC 逐构件导出的 glb 里每个构件一个 primitive，A-1 有 20,018 个图元，
 * Cesium Model 每帧要发 4 万条 draw command，实测只有 3 FPS。
 * 这里把整栋楼合并成一个 Geometry（position / normal / a_color / a_cid），
 * 用一张 512×N 的 R8 可见性纹理保存每个构件的显隐，逐构件显隐仍然有效。
 */

/** 可见性纹理宽度（纹素数），高度按构件数向上取整 */
const VIS_WIDTH = 512;

const VS = `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec4 a_color;
in float a_cid;
// Cesium 拾取通道通过 batchId 从 batchTable 取 pickColor，必须声明该属性
in float batchId;

uniform sampler2D u_visibility;
uniform vec2 u_visSize;

out vec4 v_color;
out vec3 v_normalEC;
out float v_highlight;
out float v_dim;

vec4 czm_computePosition();

void main() {
  float cid = floor(a_cid + 0.5);
  float row = floor(cid / u_visSize.x);
  float col = cid - row * u_visSize.x;
  float vis = texture(u_visibility, vec2((col + 0.5) / u_visSize.x, (row + 0.5) / u_visSize.y)).r;

  v_color = a_color;
  // 可见性纹理：0 隐藏，64 半透明弱化（设备聚焦时其余构件），128 高亮/定位，255 普通可见
  v_highlight = (vis > 0.42 && vis < 0.75) ? 1.0 : 0.0;
  v_dim = (vis > 0.12 && vis < 0.4) ? 1.0 : 0.0;
  vec3 n = mat3(u_modifiedModelView) * normal;
  float nl = length(n);
  // 少数构件法线可能退化，避免 normalize(0) 产生 NaN 导致整片三角形被丢弃
  v_normalEC = nl > 1e-6 ? n / nl : vec3(0.0, 0.0, 1.0);

  if (vis < 0.1) {
    // 构件被隐藏：推到裁剪空间外，不产生片元
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    return;
  }
  gl_Position = czm_modelViewProjectionRelativeToEye * czm_computePosition();
  // 聚焦 / 选中构件永远画在最前，确保不被外壳或其他构件遮挡：
  // 普通深度模式下把 z 压到近平面；Cesium 对数深度模式的片元深度由 gl_Position.w 决定，
  // 因此等比缩放整个裁剪坐标，保持 x/y 屏幕位置不变的同时把 w 压到近平面附近。
  if (v_highlight > 0.5 && gl_Position.w > 0.0) {
#ifdef LOG_DEPTH
    gl_Position *= (czm_currentFrustum.x + 0.01) / gl_Position.w;
#else
    gl_Position.z = -gl_Position.w;
#endif
  }
}
`;

const FS = `
in vec4 v_color;
in vec3 v_normalEC;
in float v_highlight;
in float v_dim;

uniform vec3 u_tint;
uniform float u_tintAmount;
uniform float u_opacity;
uniform float u_dimOpacity;
uniform float u_useVertexColor;

void main() {
  float diffuse = max(dot(normalize(v_normalEC), czm_lightDirectionEC), 0.0);
  float shade = 0.42 + 0.58 * diffuse;
  vec3 base = u_useVertexColor > 0.5 ? v_color.rgb : vec3(0.86, 0.87, 0.89);
  base = mix(base, u_tint, u_tintAmount);
  base = mix(base, vec3(0.08, 0.92, 1.0), v_highlight * 0.9);
  float alpha = v_color.a * u_opacity * mix(1.0, u_dimOpacity, v_dim);
  out_FragColor = vec4(base * shade, alpha);
}
`;

interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  colors: Uint8Array;
  cids: Uint16Array;
  indices: Uint32Array;
  cidNames: string[];
  /** 每个构件（cid）的局部包围盒，用于构件级定位与方位计算 */
  cidMin: Float32Array;
  cidMax: Float32Array;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
}

function computeCidBounds(
  positions: Float32Array,
  cids: Uint16Array,
  cidCount: number
): { cidMin: Float32Array; cidMax: Float32Array } {
  const cidMin = new Float32Array(cidCount * 3).fill(Infinity);
  const cidMax = new Float32Array(cidCount * 3).fill(-Infinity);
  for (let i = 0; i < cids.length; i += 1) {
    const cid = cids[i];
    if (cid >= cidCount) continue;
    const vb = i * 3;
    const cb = cid * 3;
    for (let k = 0; k < 3; k += 1) {
      const v = positions[vb + k];
      if (v < cidMin[cb + k]) cidMin[cb + k] = v;
      if (v > cidMax[cb + k]) cidMax[cb + k] = v;
    }
  }
  for (let cid = 0; cid < cidCount; cid += 1) {
    const cb = cid * 3;
    if (!Number.isFinite(cidMin[cb])) {
      cidMin[cb] = cidMin[cb + 1] = cidMin[cb + 2] = 0;
      cidMax[cb] = cidMax[cb + 1] = cidMax[cb + 2] = 0;
    }
  }
  return { cidMin, cidMax };
}

/** 从紧凑 .mesh（离线流水线产物）读取 */
function parseMeshBuffer(buffer: ArrayBuffer): MeshData {
  const view = new DataView(buffer);
  const magic = String.fromCharCode(...new Uint8Array(buffer, 0, 6));
  if (magic !== 'CMESH1') throw new Error('不是有效的 .mesh 文件');
  const version = view.getUint32(8, true);
  if (version !== 1) throw new Error(`不支持的 .mesh 版本 ${version}`);
  const cidCount = view.getUint32(12, true);
  const vertexCount = view.getUint32(16, true);
  const indexCount = view.getUint32(20, true);
  const bboxMin: [number, number, number] = [
    view.getFloat32(24, true),
    view.getFloat32(28, true),
    view.getFloat32(32, true),
  ];
  const bboxMax: [number, number, number] = [
    view.getFloat32(36, true),
    view.getFloat32(40, true),
    view.getFloat32(44, true),
  ];
  const posScale = view.getFloat32(48, true);
  const flags = view.getUint32(52, true);
  const nameBytes = view.getUint32(56, true);
  let offset = 64;

  const positions = flags & 1 ? new Int16Array(buffer, offset, vertexCount * 3) : null;
  const positionsF = positions ? null : new Float32Array(buffer, offset, vertexCount * 3);
  offset += positions ? vertexCount * 6 : vertexCount * 12;
  offset = (offset + 3) & ~3;

  const normalsI = new Int8Array(buffer, offset, vertexCount * 3);
  offset += vertexCount * 3;
  offset = (offset + 3) & ~3;

  const colors = new Uint8Array(buffer, offset, vertexCount * 4);
  offset += vertexCount * 4;

  const cids = new Uint16Array(buffer, offset, vertexCount);
  offset += vertexCount * 2;
  offset = (offset + 3) & ~3;

  const indices = new Uint32Array(buffer, offset, indexCount);
  offset += indexCount * 4;

  const nameBlob = new Uint8Array(buffer, offset, nameBytes);
  const cidNames = new TextDecoder().decode(nameBlob).split('\n');

  const outPos = new Float32Array(vertexCount * 3);
  if (positions) {
    // 流水线写入的是 q = round(P / posScale)，反量化直接乘 posScale
    for (let i = 0; i < outPos.length; i += 1) outPos[i] = positions[i] * posScale;
  } else if (positionsF) {
    outPos.set(positionsF);
  }
  const outNormals = new Float32Array(vertexCount * 3);
  for (let i = 0; i < outNormals.length; i += 1) outNormals[i] = normalsI[i] / 127;

  const cidSlices = cids.slice();
  const { cidMin, cidMax } = computeCidBounds(outPos, cidSlices, cidCount);

  return {
    positions: outPos,
    normals: outNormals,
    colors: colors.slice(),
    cids: cidSlices,
    indices: indices.slice(),
    cidNames: cidNames.slice(0, cidCount),
    cidMin,
    cidMax,
    bboxMin,
    bboxMax,
  };
}

const COMPONENT_TYPE_BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

function readAccessor(json: any, bin: Uint8Array, index: number): {
  values: ArrayLike<number>;
  count: number;
  components: number;
  componentType: number;
  normalized: boolean;
} {
  const acc = json.accessors[index];
  const components = TYPE_COMPONENTS[acc.type] ?? 1;
  const componentType: number = acc.componentType;
  const bytes = COMPONENT_TYPE_BYTES[componentType];
  const count = acc.count;
  const out = new Float32Array(count * components);
  const bv = json.bufferViews[acc.bufferView];
  const base = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0);
  const stride = bv.byteStride ?? components * bytes;
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const scale =
    componentType === 5121 ? (acc.normalized ? 1 / 255 : 1) :
    componentType === 5123 ? (acc.normalized ? 1 / 65535 : 1) :
    componentType === 5120 ? (acc.normalized ? 1 / 127 : 1) :
    componentType === 5122 ? (acc.normalized ? 1 / 32767 : 1) : 1;
  for (let i = 0; i < count; i += 1) {
    const p = base + i * stride;
    for (let c = 0; c < components; c += 1) {
      const q = p + c * bytes;
      let v = 0;
      if (componentType === 5126) v = dv.getFloat32(q, true);
      else if (componentType === 5121) v = dv.getUint8(q);
      else if (componentType === 5120) v = dv.getInt8(q);
      else if (componentType === 5123) v = dv.getUint16(q, true);
      else if (componentType === 5122) v = dv.getInt16(q, true);
      else if (componentType === 5125) v = dv.getUint32(q, true);
      out[i * components + c] = v * scale;
    }
  }
  return { values: out, count, components, componentType, normalized: !!acc.normalized };
}

/** 直接解析 glb 并合批（流水线产物缺失时的后备路径） */
async function loadFromGlb(url: string): Promise<MeshData> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`glb 下载失败 ${res.status}`);
  const buffer = await res.arrayBuffer();
  const dv = new DataView(buffer);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('不是有效的 glb');
  const jsonLen = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, jsonLen)).replace(/\0+$/, '').trim());
  let binOffset = 20 + jsonLen;
  const binLen = dv.getUint32(binOffset, true);
  binOffset += 8;
  const bin = new Uint8Array(buffer, binOffset, binLen);

  const nodesWithMesh = (json.nodes ?? []).map((n: any, i: number) => ({ ...n, index: i }))
    .filter((n: any) => n.mesh != null);

  const chunks: { name: string; pos: Float32Array; nor: Float32Array; col: Uint8Array; idx: Uint32Array }[] = [];
  for (const node of nodesWithMesh) {
    const mesh = json.meshes[node.mesh];
    for (const prim of mesh.primitives ?? []) {
      const attrs = prim.attributes ?? {};
      if (attrs.POSITION == null) continue;
      const posAcc = readAccessor(json, bin, attrs.POSITION);
      const norAcc = attrs.NORMAL != null ? readAccessor(json, bin, attrs.NORMAL) : null;
      const colAcc = attrs.COLOR_0 != null ? readAccessor(json, bin, attrs.COLOR_0) : null;
      const idxAcc = prim.indices != null ? readAccessor(json, bin, prim.indices) : null;
      const n = posAcc.count;
      const pos = new Float32Array(n * 3);
      const nor = new Float32Array(n * 3);
      const col = new Uint8Array(n * 4).fill(255);
      // glTF Y-up → ENU Z-up： (x, y, z)gltf => (x, -z, y)
      for (let i = 0; i < n; i += 1) {
        pos[i * 3] = posAcc.values[i * 3];
        pos[i * 3 + 1] = -posAcc.values[i * 3 + 2];
        pos[i * 3 + 2] = posAcc.values[i * 3 + 1];
        if (norAcc) {
          nor[i * 3] = norAcc.values[i * 3];
          nor[i * 3 + 1] = -norAcc.values[i * 3 + 2];
          nor[i * 3 + 2] = norAcc.values[i * 3 + 1];
        }
        if (colAcc) {
          const c = colAcc.componentType === 5126 ? 255 : 1;
          col[i * 4] = colAcc.values[i * colAcc.components] * c;
          col[i * 4 + 1] = colAcc.values[i * colAcc.components + 1] * c;
          col[i * 4 + 2] = colAcc.values[i * colAcc.components + 2] * c;
          col[i * 4 + 3] = colAcc.components > 3 ? colAcc.values[i * colAcc.components + 3] * c : 255;
        }
      }
      const idx = idxAcc ? Uint32Array.from(idxAcc.values as ArrayLike<number>) : Uint32Array.from({ length: n }, (_, i) => i);
      chunks.push({ name: node.name ?? `node-${node.index}`, pos, nor, col, idx });
    }
  }

  let vertexCount = 0;
  let indexCount = 0;
  for (const c of chunks) {
    vertexCount += c.pos.length / 3;
    indexCount += c.idx.length;
  }
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const colors = new Uint8Array(vertexCount * 4);
  const cids = new Uint16Array(vertexCount);
  const indices = new Uint32Array(indexCount);
  const cidNames: string[] = [];
  let vOff = 0;
  let iOff = 0;
  const bboxMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const bboxMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  chunks.forEach((chunk, cid) => {
    const n = chunk.pos.length / 3;
    positions.set(chunk.pos, vOff * 3);
    normals.set(chunk.nor, vOff * 3);
    colors.set(chunk.col, vOff * 4);
    cids.fill(cid, vOff, vOff + n);
    for (let i = 0; i < chunk.idx.length; i += 1) indices[iOff + i] = chunk.idx[i] + vOff;
    cidNames.push(chunk.name);
    for (let i = 0; i < n; i += 1) {
      for (let k = 0; k < 3; k += 1) {
        const v = chunk.pos[i * 3 + k];
        if (v < bboxMin[k]) bboxMin[k] = v;
        if (v > bboxMax[k]) bboxMax[k] = v;
      }
    }
    vOff += n;
    iOff += chunk.idx.length;
  });
  const { cidMin, cidMax } = computeCidBounds(positions, cids, cidNames.length);
  return { positions, normals, colors, cids, indices, cidNames, cidMin, cidMax, bboxMin, bboxMax };
}

async function inflate(buffer: ArrayBuffer): Promise<ArrayBuffer> {
  const head = new Uint8Array(buffer, 0, 2);
  if (head[0] !== 0x1f || head[1] !== 0x8b) return buffer;
  const DS = (globalThis as any).DecompressionStream;
  if (!DS) throw new Error('浏览器不支持 DecompressionStream，无法解压 .mesh');
  const stream = new Blob([buffer]).stream().pipeThrough(new DS('gzip'));
  return new Response(stream).arrayBuffer();
}

async function loadMeshData(url: string): Promise<MeshData> {
  const res = await fetch(url);
  if (res.ok) {
    return parseMeshBuffer(await inflate(await res.arrayBuffer()));
  }
  throw new Error(`下载失败 ${res.status}`);
}

/**
 * 同一份网格文件可能被多个实例图层复用（如 19 栋宿舍楼共用 dormitory.ifc）。
 * 以 url 为键缓存解析结果：只下载、解析一次，各实例共享 CPU 端顶点数组，
 * GPU 缓冲仍由各自的 Primitive 独立上传，逐栋显隐/透明度/位姿互不影响。
 */
const meshCache = new Map<string, Promise<MeshData>>();
const glbCache = new Map<string, Promise<MeshData>>();
const ifcCache = new Map<string, Promise<MeshData>>();

function loadIfcShared(url: string, componentsUrl?: string): Promise<MeshData> {
  const cached = ifcCache.get(url);
  if (cached) return cached;
  const job = loadIfcMeshData(url, componentsUrl);
  ifcCache.set(url, job);
  job.catch(() => ifcCache.delete(url));
  return job;
}

function loadMeshDataShared(url: string): Promise<MeshData> {
  const cached = meshCache.get(url);
  if (cached) return cached;
  const job = loadMeshData(url);
  meshCache.set(url, job);
  job.catch(() => meshCache.delete(url));
  return job;
}

function loadFromGlbShared(url: string): Promise<MeshData> {
  const cached = glbCache.get(url);
  if (cached) return cached;
  const job = loadFromGlb(url);
  glbCache.set(url, job);
  job.catch(() => glbCache.delete(url));
  return job;
}

export interface BatchedModelInfo {
  /** 构件数（cid 数） */
  components: number;
  triangles: number;
  vertices: number;
  /** 合批后该图层的 draw command 数量（颜色通道，不含拾取） */
  drawCalls: number;
}

export async function loadBatchedModel(
  viewer: Viewer,
  layer: ModelLayer,
  pose: ModelPose
): Promise<GlbLayerHandle & { info: BatchedModelInfo }> {
  if (!layer.origin) throw new Error(`${layer.name} 缺少锚点配置 origin`);
  const url = withBase(layer.url ?? '');
  const isIfc = layer.type === 'ifc' || /\.ifc(\?|$)/i.test(url);
  // 合批网格（.mesh）仍作为优先快路径；ifc 图层无 mesh 时用 web-ifc 直读解析，
  // glb 图层保持原有「先 mesh，失败回退 glb」逻辑。
  const meshUrl = layer.mesh ? withBase(layer.mesh) : isIfc ? undefined : url.replace(/\.glb$/i, '.mesh');
  let data: MeshData | null = null;
  if (meshUrl) {
    try {
      data = await loadMeshDataShared(meshUrl);
    } catch (err) {
      if (!isIfc && !url) throw err;
      console.warn(
        `[模型图层] ${layer.name} ${isIfc ? 'IFC 直读解析' : '.mesh 不可用，回退解析 glb'}`,
        err
      );
    }
  }
  if (!data) {
    if (isIfc) {
      if (!url) throw new Error(`${layer.name} 缺少 IFC 地址`);
      data = await loadIfcShared(url, layer.components ? withBase(layer.components) : undefined);
    } else {
      if (!url) throw new Error(`${layer.name} 缺少模型地址`);
      data = await loadFromGlbShared(url);
    }
  }

  const localSphere = new BoundingSphere(
    new Cartesian3(
      (data.bboxMin[0] + data.bboxMax[0]) / 2,
      (data.bboxMin[1] + data.bboxMax[1]) / 2,
      (data.bboxMin[2] + data.bboxMax[2]) / 2
    ),
    Math.hypot(
      data.bboxMax[0] - data.bboxMin[0],
      data.bboxMax[1] - data.bboxMin[1],
      data.bboxMax[2] - data.bboxMin[2]
    ) / 2
  );

  const geometry = new Geometry({
    attributes: {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT,
        componentsPerAttribute: 3,
        values: data.positions,
        normalize: false,
      }),
      normal: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT,
        componentsPerAttribute: 3,
        values: data.normals,
        normalize: false,
      }),
      a_color: new GeometryAttribute({
        componentDatatype: ComponentDatatype.UNSIGNED_BYTE,
        componentsPerAttribute: 4,
        values: data.colors,
        normalize: true,
      }),
      a_cid: new GeometryAttribute({
        componentDatatype: ComponentDatatype.UNSIGNED_SHORT,
        componentsPerAttribute: 1,
        values: data.cids,
        normalize: false,
      }),
    } as any,
    indices: data.indices,
    primitiveType: PrimitiveType.TRIANGLES,
    boundingSphere: localSphere,
  });

  // 可见性纹理：每个构件 1 字节，默认全 1（可见）
  const rows = Math.max(1, Math.ceil(data.cidNames.length / VIS_WIDTH));
  const visBytes = new Uint8Array(VIS_WIDTH * rows).fill(255);
  const context = (viewer.scene as any).context;
  // Texture 未在 Cesium 公开入口导出，从运行时的默认纹理反取构造器，
  // 避免深路径引入第二份模块实例导致 Material 的 instanceof 判定失效。
  const TextureCtor = context.defaultTexture.constructor;
  const texture = new TextureCtor({
    context,
    width: VIS_WIDTH,
    height: rows,
    pixelFormat: PixelFormat.RED,
    pixelDatatype: PixelDatatype.UNSIGNED_BYTE,
    source: { width: VIS_WIDTH, height: rows, arrayBufferView: visBytes },
    // 着色器按 row = floor(cid / VIS_WIDTH) 直接采样行号；Texture 默认 flipY=true 会把行上下翻转，
    // 导致 setNodeVisible(cid) 实际隐藏镜像行上的另一个构件（构件树点选错位）。
    flipY: false,
  });

  // Appearance 支持自定义 uniform map（材质 fabric 不认 Texture 实例，这里直接用 appearance.uniforms）
  const uniforms: Record<string, unknown> = {
    u_visibility: texture,
    u_visSize: new Cartesian2(VIS_WIDTH, rows),
    u_tint: new Cartesian3(1, 1, 1),
    u_tintAmount: 0,
    u_opacity: 1,
    u_dimOpacity: 0.2,
    u_useVertexColor: 1,
  };
  const appearance = new Appearance({
    translucent: false,
    closed: false,
    vertexShaderSource: VS,
    fragmentShaderSource: FS,
    renderState: {
      depthTest: { enabled: true },
      depthMask: true,
      // IFC 网格存在绕序不一致，关闭背面剔除避免半边缺失
      cull: { enabled: false },
      blending: BlendingState.ALPHA_BLEND,
    },
  });
  (appearance as any).uniforms = uniforms;

  const worldMatrix = modelMatrixFor(pose);
  const primitive = new Primitive({
    geometryInstances: new GeometryInstance({
      geometry,
      id: layer.id,
      modelMatrix: Matrix4.IDENTITY,
    }),
    appearance,
    modelMatrix: worldMatrix,
    asynchronous: false,
    allowPicking: true,
    releaseGeometryInstances: false,
    compressVertices: false,
    shadows: ShadowMode.DISABLED,
    // 相对中心（RTC）渲染：Cesium 会用 u_modifiedModelView 在着色器里叠加位姿，
    // 校准面板改经纬度/旋转/缩放时无需重建 Primitive。该选项未列入公开类型。
    rtcCenter: Cartesian3.ZERO,
  } as any);
  viewer.scene.primitives.add(primitive);

  const worldSphere = BoundingSphere.transform(localSphere, worldMatrix, new BoundingSphere());
  /** 节点名 → 构件 id 集合（一个 glTF node 可能拆成多个 primitive） */
  const cidByName = new Map<string, number[]>();
  data.cidNames.forEach((name, cid) => {
    const list = cidByName.get(name);
    if (list) list.push(cid);
    else cidByName.set(name, [cid]);
  });
  const hidden = new Set<number>();
  const highlighted = new Set<number>();
  /** 非空表示处于「设备聚焦」：仅集合内构件高亮，其余构件弱化为 80% 透明 */
  let focusSet: Set<number> | null = null;
  const repaintVisibility = (): void => {
    for (let cid = 0; cid < data.cidNames.length; cid += 1) {
      let value = 255;
      if (hidden.has(cid)) value = 0;
      else if (focusSet) value = focusSet.has(cid) ? 128 : 64;
      else if (highlighted.has(cid)) value = 128;
      visBytes[cid] = value;
    }
  };
  let flushPending = false;
  const flushVisibility = (): void => {
    flushPending = false;
    texture.copyFrom({ source: { width: VIS_WIDTH, height: rows, arrayBufferView: visBytes } });
    viewer.scene.requestRender();
  };
  const scheduleFlush = (): void => {
    if (flushPending) return;
    flushPending = true;
    queueMicrotask(flushVisibility);
  };

  await new Promise<void>((resolve) => {
    const remove = viewer.scene.postRender.addEventListener(() => {
      remove();
      resolve();
    });
    viewer.scene.requestRender();
  });

  const componentCenterOf = (name: string): [number, number, number] | null => {
    const list = cidByName.get(name);
    if (!list?.length) return null;
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const cid of list) {
      const b = cid * 3;
      if (!Number.isFinite(data.cidMin[b])) continue;
      if (data.cidMin[b] < minX) minX = data.cidMin[b];
      if (data.cidMin[b + 1] < minY) minY = data.cidMin[b + 1];
      if (data.cidMin[b + 2] < minZ) minZ = data.cidMin[b + 2];
      if (data.cidMax[b] > maxX) maxX = data.cidMax[b];
      if (data.cidMax[b + 1] > maxY) maxY = data.cidMax[b + 1];
      if (data.cidMax[b + 2] > maxZ) maxZ = data.cidMax[b + 2];
    }
    if (!Number.isFinite(minX)) return null;
    return [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
  };
  const localToWorldPoint = (local: [number, number, number]): Cartesian3 =>
    Matrix4.multiplyByPoint(
      primitive.modelMatrix,
      new Cartesian3(local[0], local[1], local[2]),
      new Cartesian3()
    );

  return {
    model: {
      ready: true,
      get boundingSphere() {
        return worldSphere;
      },
    } as unknown as GlbLayerHandle['model'],
    localRadius: localSphere.radius,
    info: {
      components: data.cidNames.length,
      triangles: data.indices.length / 3,
      vertices: data.positions.length / 3,
      drawCalls: 1,
    },
    setVisible(visible: boolean) {
      primitive.show = visible;
      viewer.scene.requestRender();
    },
    setOpacity(alpha: number) {
      uniforms.u_opacity = Math.min(1, Math.max(0, alpha));
      viewer.scene.requestRender();
    },
    setHighlight(on: boolean) {
      uniforms.u_tintAmount = on ? 0.35 : 0;
      uniforms.u_tint = on ? new Cartesian3(0.49, 0.95, 1) : new Cartesian3(1, 1, 1);
      viewer.scene.requestRender();
    },
    applyPose(next: ModelPose) {
      const nextMatrix = modelMatrixFor(next);
      primitive.modelMatrix = nextMatrix;
      BoundingSphere.transform(localSphere, nextMatrix, worldSphere);
      viewer.scene.requestRender();
    },
    setNodeVisible(name: string, visible: boolean) {
      const list = cidByName.get(name);
      if (!list) return false;
      for (const cid of list) {
        if (visible) {
          hidden.delete(cid);
        } else {
          hidden.add(cid);
          highlighted.delete(cid);
        }
      }
      repaintVisibility();
      scheduleFlush();
      return true;
    },
    highlightComponents(names: string[]) {
      let next = 0;
      for (const name of names) {
        const list = cidByName.get(name);
        if (list) next += list.length;
      }
      if (!next && !highlighted.size && !focusSet) return false;
      focusSet = null;
      highlighted.clear();
      for (const name of names) {
        const list = cidByName.get(name);
        if (!list) continue;
        for (const cid of list) {
          hidden.delete(cid);
          highlighted.add(cid);
        }
      }
      repaintVisibility();
      scheduleFlush();
      return next > 0;
    },
    clearComponentHighlight() {
      if (!highlighted.size && !focusSet) return;
      highlighted.clear();
      focusSet = null;
      repaintVisibility();
      scheduleFlush();
    },
    /**
     * 构件聚焦 / 定位：names 内构件高亮并强制置前，其余构件（未显隐者）统一按 dimOpacity
     * 作为不透明度渲染（0.9 = 90% 不透明，0.8 = 80% 不透明）；names 为空则整栋弱化。
     */
    focusComponents(names: string[], dimOpacity = 0.9) {
      const focus = new Set<number>();
      for (const name of names) {
        const list = cidByName.get(name);
        if (!list) continue;
        for (const cid of list) {
          hidden.delete(cid);
          focus.add(cid);
        }
      }
      if (names.length > 0 && focus.size === 0) return false;
      focusSet = focus;
      highlighted.clear();
      uniforms.u_dimOpacity = Math.min(1, Math.max(0, dimOpacity));
      repaintVisibility();
      scheduleFlush();
      return true;
    },
    getComponentFocus() {
      const total = data.cidNames.length;
      let focusCount = 0;
      let dimmedCount = 0;
      if (focusSet) {
        for (let cid = 0; cid < total; cid += 1) {
          if (focusSet.has(cid)) focusCount += 1;
          else if (!hidden.has(cid)) dimmedCount += 1;
        }
      }
      return {
        active: Boolean(focusSet),
        total,
        focusCount,
        dimmedCount,
        dimOpacity: uniforms.u_dimOpacity as number,
      };
    },
    clearComponentFocus() {
      if (!focusSet) return;
      focusSet = null;
      repaintVisibility();
      scheduleFlush();
    },
    getComponentCenter(name: string) {
      return componentCenterOf(name);
    },
    /** 构件中心（世界坐标）：设备上图挂构件用，水平误差 0 */
    getComponentWorldPosition(name: string) {
      const center = componentCenterOf(name);
      return center ? localToWorldPoint(center) : null;
    },
    /** 模型局部坐标 → 世界坐标：房间/楼层锚点用，位姿变化后自动跟随 */
    localToWorld(local: [number, number, number]) {
      return localToWorldPoint(local);
    },
    locateComponents(
      names: string[],
      options: { pitch?: number; minRange?: number; raiseAboveRoof?: boolean } = {}
    ) {
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      for (const name of names) {
        const list = cidByName.get(name);
        if (!list) continue;
        for (const cid of list) {
          const b = cid * 3;
          if (!Number.isFinite(data.cidMin[b])) continue;
          if (data.cidMin[b] < minX) minX = data.cidMin[b];
          if (data.cidMin[b + 1] < minY) minY = data.cidMin[b + 1];
          if (data.cidMin[b + 2] < minZ) minZ = data.cidMin[b + 2];
          if (data.cidMax[b] > maxX) maxX = data.cidMax[b];
          if (data.cidMax[b + 1] > maxY) maxY = data.cidMax[b + 1];
          if (data.cidMax[b + 2] > maxZ) maxZ = data.cidMax[b + 2];
        }
      }
      if (!Number.isFinite(minX)) return false;
      const localCenter = new Cartesian3(
        (minX + maxX) / 2,
        (minY + maxY) / 2,
        (minZ + maxZ) / 2
      );
      const radius = Math.max(
        1.2,
        Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2
      );
      const world = BoundingSphere.transform(
        new BoundingSphere(localCenter, radius),
        primitive.modelMatrix,
        new BoundingSphere()
      );
      // 构件/楼层的真实几何包围盒中心：显式落点，保证中心精确位于画面中心
      // 默认保持用户当前航向与俯角；查找室内/地下设备时可指定俯角并抬高机位到屋面以上，
      // 避免相机落进楼层/墙体内部被遮挡。
      const pitch = options.pitch ?? viewer.camera.pitch;
      let minRange = options.minRange ?? 22;
      if (options.raiseAboveRoof) {
        const roofZ = Number.isFinite(data.bboxMax[2]) ? data.bboxMax[2] : maxZ;
        const needHeight = roofZ + 5 - localCenter.z;
        const sinAbs = Math.sin(Math.abs(pitch));
        if (needHeight > 0 && sinAbs > 0.2) {
          minRange = Math.max(minRange, needHeight / sinAbs + 2);
        }
      }
      flyToBox(viewer, world.center, radius, {
        minRange,
        duration: 1,
        ...(options.pitch !== undefined ? { pitch } : {}),
      });
      return true;
    },
    getWorldCorners() {
      const [x0, y0, z0] = data.bboxMin;
      const [x1, y1, z1] = data.bboxMax;
      if (![x0, y0, z0, x1, y1, z1].every((v) => Number.isFinite(v))) return null;
      const matrix = primitive.modelMatrix;
      const corners: Cartesian3[] = [];
      for (const x of [x0, x1]) {
        for (const y of [y0, y1]) {
          for (const z of [z0, z1]) {
            corners.push(
              Matrix4.multiplyByPoint(matrix, new Cartesian3(x, y, z), new Cartesian3())
            );
          }
        }
      }
      return corners;
    },
    /**
     * 名称标签锚点：模型局部包围盒顶面中心（不是 ECEF 轴对齐盒）。
     * ENU 局部系下顶面中心才能正对楼顶，避免用世界 AABB 时被坐标轴倾斜拉高、偏移。
     */
    getTopCenter(offset: number) {
      const [minX, minY] = data.bboxMin;
      const [maxX, maxY, maxZ] = data.bboxMax;
      if (![minX, minY, maxX, maxY, maxZ].every((v) => Number.isFinite(v))) return null;
      const local = new Cartesian3((minX + maxX) / 2, (minY + maxY) / 2, maxZ + offset);
      return Matrix4.multiplyByPoint(primitive.modelMatrix, local, new Cartesian3());
    },
  };
}

export type { MeshData };
