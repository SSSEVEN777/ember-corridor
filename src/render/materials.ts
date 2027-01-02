/**
 * 程序化美术调色板与材质工厂（仅四色系：炭黑 / 暗红 / 琥珀 / 霜蓝 + 少量暖白）。
 * 全部材质为 StandardMaterial；发光件用 emissiveColor + disableLighting（不使用 GlowLayer / 后处理 / 实时阴影）。
 */
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import type { Scene } from '@babylonjs/core/scene';

export const PALETTE = {
  charcoal: Color3.FromHexString('#14161A'),
  slate: Color3.FromHexString('#23262C'),
  darkRed: Color3.FromHexString('#7A1E1E'),
  deepRed: Color3.FromHexString('#4A1212'),
  amber: Color3.FromHexString('#FFB347'),
  amberHot: Color3.FromHexString('#FFD9A0'),
  frost: Color3.FromHexString('#7FD8FF'),
  warmWhite: Color3.FromHexString('#F2E6D8'),
} as const;

/** 地面 / 雾 / 环境色的房间主题（随 roomIndex 递增：越往后熔炉越亮）。 */
export interface RoomTheme {
  readonly index: number;
  readonly fog: Color3;
  readonly fogDensity: number;
  readonly hemiDiffuse: Color3;
  readonly hemiGround: Color3;
  readonly hemiIntensity: number;
  readonly furnaceColor: Color3;
  readonly furnaceIntensity: number;
  readonly furnacePosition: { x: number; y: number; z: number };
  readonly emberGlow: number;
  readonly gridColor: Color3;
  readonly sigil: boolean;
}

function mix(a: Color3, b: Color3, t: number): Color3 {
  return new Color3(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t);
}

export const ROOM_THEMES: readonly RoomTheme[] = [
  {
    index: 0,
    fog: mix(Color3.FromHexString('#14161A'), PALETTE.darkRed, 0.22),
    fogDensity: 0.016,
    hemiDiffuse: PALETTE.warmWhite,
    hemiGround: PALETTE.deepRed,
    hemiIntensity: 0.5,
    furnaceColor: PALETTE.amber,
    furnaceIntensity: 0.22,
    furnacePosition: { x: 0, y: 3.2, z: -6.5 },
    emberGlow: 0.35,
    gridColor: mix(PALETTE.darkRed, PALETTE.amber, 0.25),
    sigil: false,
  },
  {
    index: 1,
    fog: mix(Color3.FromHexString('#14161A'), PALETTE.darkRed, 0.28),
    fogDensity: 0.017,
    hemiDiffuse: PALETTE.warmWhite,
    hemiGround: PALETTE.deepRed,
    hemiIntensity: 0.5,
    furnaceColor: PALETTE.amber,
    furnaceIntensity: 0.34,
    furnacePosition: { x: -3.5, y: 3.4, z: -6.5 },
    emberGlow: 0.45,
    gridColor: mix(PALETTE.darkRed, PALETTE.amber, 0.35),
    sigil: false,
  },
  {
    index: 2,
    fog: mix(Color3.FromHexString('#14161A'), PALETTE.frost, 0.12),
    fogDensity: 0.016,
    hemiDiffuse: mix(PALETTE.warmWhite, PALETTE.frost, 0.45),
    hemiGround: mix(PALETTE.deepRed, PALETTE.frost, 0.12),
    hemiIntensity: 0.52,
    furnaceColor: PALETTE.frost,
    furnaceIntensity: 0.3,
    furnacePosition: { x: 2.5, y: 3.4, z: -6.5 },
    emberGlow: 0.4,
    gridColor: mix(PALETTE.darkRed, PALETTE.frost, 0.55),
    sigil: false,
  },
  {
    index: 3,
    fog: mix(Color3.FromHexString('#14161A'), PALETTE.darkRed, 0.32),
    fogDensity: 0.018,
    hemiDiffuse: PALETTE.warmWhite,
    hemiGround: PALETTE.deepRed,
    hemiIntensity: 0.5,
    furnaceColor: PALETTE.amber,
    furnaceIntensity: 0.48,
    furnacePosition: { x: 0, y: 3.6, z: -6.5 },
    emberGlow: 0.55,
    gridColor: mix(PALETTE.darkRed, PALETTE.amber, 0.5),
    sigil: false,
  },
  {
    index: 4,
    fog: mix(Color3.FromHexString('#14161A'), PALETTE.darkRed, 0.36),
    fogDensity: 0.018,
    hemiDiffuse: PALETTE.warmWhite,
    hemiGround: PALETTE.deepRed,
    hemiIntensity: 0.52,
    furnaceColor: PALETTE.amber,
    furnaceIntensity: 0.62,
    furnacePosition: { x: -2.5, y: 3.8, z: -6.5 },
    emberGlow: 0.68,
    gridColor: mix(PALETTE.darkRed, PALETTE.amber, 0.62),
    sigil: false,
  },
  {
    index: 5,
    fog: mix(Color3.FromHexString('#14161A'), PALETTE.darkRed, 0.4),
    fogDensity: 0.02,
    hemiDiffuse: PALETTE.warmWhite,
    hemiGround: PALETTE.darkRed,
    hemiIntensity: 0.54,
    furnaceColor: PALETTE.amber,
    furnaceIntensity: 0.78,
    furnacePosition: { x: 0, y: 4.0, z: -6.5 },
    emberGlow: 0.8,
    gridColor: mix(PALETTE.darkRed, PALETTE.amber, 0.75),
    sigil: false,
  },
  {
    index: 6,
    fog: mix(Color3.FromHexString('#14161A'), PALETTE.darkRed, 0.46),
    fogDensity: 0.022,
    hemiDiffuse: mix(PALETTE.warmWhite, PALETTE.amber, 0.3),
    hemiGround: PALETTE.darkRed,
    hemiIntensity: 0.56,
    furnaceColor: PALETTE.amber,
    furnaceIntensity: 1.0,
    furnacePosition: { x: 0, y: 4.2, z: -5.5 },
    emberGlow: 1.0,
    gridColor: mix(PALETTE.darkRed, PALETTE.amber, 0.9),
    sigil: true,
  },
];

export function getRoomTheme(roomIndex: number): RoomTheme {
  return ROOM_THEMES[Math.max(0, Math.min(ROOM_THEMES.length - 1, Math.floor(roomIndex)))] as RoomTheme;
}

/** 受光实体材质。 */
export function createLitMaterial(
  scene: Scene,
  name: string,
  diffuse: Color3,
  emissive?: Color3,
  emissiveScale = 1,
  specular?: Color3,
  specularPower = 24,
): StandardMaterial {
  const mat = new StandardMaterial(name, scene);
  mat.diffuseColor = diffuse.clone();
  mat.specularColor = specular ? specular.clone() : new Color3(0.08, 0.07, 0.06);
  mat.specularPower = specularPower;
  if (emissive) mat.emissiveColor = emissive.scale(emissiveScale);
  mat.backFaceCulling = true;
  return mat;
}

/** 自发光（unlit）材质：emissiveColor + disableLighting。 */
export function createGlowMaterial(
  scene: Scene,
  name: string,
  color: Color3,
  alpha = 1,
  doubleSided = false,
): StandardMaterial {
  const mat = new StandardMaterial(name, scene);
  mat.diffuseColor = Color3.Black();
  mat.specularColor = Color3.Black();
  mat.emissiveColor = color.clone();
  mat.disableLighting = true;
  mat.alpha = alpha;
  mat.backFaceCulling = !doubleSided;
  if (alpha < 1) mat.needDepthPrePass = false;
  return mat;
}
