declare module 'web-ifc' {
  // web-ifc 运行时通过动态 import 加载，这里只提供最小模块声明（实际接口在 ifcLoader.ts 内约束）
  export const IfcAPI: unknown;
}
