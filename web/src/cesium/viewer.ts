import { Color, Viewer } from 'cesium';
import 'cesium/Build/Cesium/Widgets/widgets.css';

export interface SceneRefs {
  viewer: Viewer;
}

/** 与 CSS 布局断点一致 */
export function isCompactViewport(): boolean {
  return window.matchMedia('(max-width: 900px)').matches;
}

export function isTouchDevice(): boolean {
  return window.matchMedia('(pointer: coarse)').matches;
}

export function createScene(container: HTMLElement): SceneRefs {
  const compact = isCompactViewport();
  const touch = isTouchDevice();
  const mobile = compact || touch;

  const viewer = new Viewer(container, {
    baseLayer: false,
    baseLayerPicker: false,
    geocoder: false,
    homeButton: false,
    sceneModePicker: false,
    navigationHelpButton: false,
    animation: false,
    timeline: false,
    fullscreenButton: false,
    infoBox: false,
    selectionIndicator: false,
    shouldAnimate: false,
    skyBox: false,
    skyAtmosphere: false,
    scene3DOnly: true,
    // 固定按 CSS 像素渲染（忽略 DPR 2/3），高分屏下像素量减少 55%~78%
    useBrowserRecommendedResolution: true,
    contextOptions: {
      // 关闭 MSAA 与 drawingBuffer 保留，统一用后处理 FXAA 抗锯齿
      webgl: {
        alpha: true,
        antialias: false,
        preserveDrawingBuffer: false,
        powerPreference: 'high-performance',
      },
    },
  });

  const scene = viewer.scene;
  // 新版 Cesium 的 Viewer 不再透传该选项，必须直接设置在 Scene 上
  scene.requestRenderMode = true;
  scene.maximumRenderTimeChange = Number.POSITIVE_INFINITY;
  scene.backgroundColor = Color.fromCssColorString('#040a12');
  scene.globe.baseColor = Color.fromCssColorString('#071320');
  scene.globe.showGroundAtmosphere = false;
  scene.globe.enableLighting = false;
  scene.fog.enabled = false;
  scene.highDynamicRange = false;
  scene.msaaSamples = 1;
  scene.postProcessStages.fxaa.enabled = true;
  // 校园尺度无需卫星级影像精度，降低瓦片层级请求与显存占用
  scene.globe.maximumScreenSpaceError = 6;
  scene.globe.tileCacheSize = 60;
  scene.globe.preloadSiblings = false;
  // 校园尺度（约 1 km 见方）的初始限制，总览取景后由 CameraDirector 按实测高度收紧上限
  scene.screenSpaceCameraController.minimumZoomDistance = 110;
  scene.screenSpaceCameraController.maximumZoomDistance = 1600;
  // Cesium 只有在开启碰撞检测时才会真正执行最小/最大缩放距离的限制
  scene.screenSpaceCameraController.enableCollisionDetection = true;

  if (mobile) {
    viewer.resolutionScale = 0.9;
    // 手机屏幕小，适当放宽瓦片精度，换取更少的瓦片请求与更快的首屏
    scene.globe.maximumScreenSpaceError = 8;
    scene.globe.tileCacheSize = 40;
  }

  viewer.cesiumWidget.creditContainer.classList.add('credit-bar');
  scene.requestRender();

  return { viewer };
}
