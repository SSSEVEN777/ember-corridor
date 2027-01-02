/**
 * 程序化几何：竞技场、敌人、玩家武器、弹丸模板。
 * 全部用 MeshBuilder + StandardMaterial；同材质静态件通过 MergeMeshes 合并以控制 draw call。
 * 每个敌人实例 = 1 个根部 TransformNode + 最多 3 个合并子网格（body / accent / glow）。
 */
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { DynamicTexture } from '@babylonjs/core/Materials/Textures/dynamicTexture';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Constants } from '@babylonjs/core/Engines/constants';
import type { Scene } from '@babylonjs/core/scene';
import type { EnemyKind, Obstacle } from '../core/types';
import { ARENA } from '../core';
import {
  PALETTE,
  createGlowMaterial,
  createLitMaterial,
  getRoomTheme,
  type RoomTheme,
} from './materials';

/** body = 主甲/躯干，accent = 副色（甲片/布料），glow = 余烬自发光，gem = 霜蓝封印/冰晶自发光。 */
type MatGroupKey = 'body' | 'accent' | 'glow' | 'gem';
type PartGroupKey = MatGroupKey;
const GROUPS: readonly MatGroupKey[] = ['body', 'accent', 'glow', 'gem'];
const PART_GROUPS: readonly PartGroupKey[] = GROUPS;

interface PartSpec {
  group: PartGroupKey;
  mesh: Mesh;
}

class PartKit {
  private parts: PartSpec[] = [];

  add(
    group: PartGroupKey,
    mesh: Mesh,
    pos: readonly [number, number, number],
    rot?: readonly [number, number, number],
    scale?: readonly [number, number, number],
  ): void {
    mesh.position.set(pos[0], pos[1], pos[2]);
    if (rot) mesh.rotation.set(rot[0], rot[1], rot[2]);
    if (scale) mesh.scaling.set(scale[0], scale[1], scale[2]);
    mesh.isPickable = false;
    this.parts.push({ group, mesh });
  }

  box(
    group: PartGroupKey,
    size: readonly [number, number, number],
    pos: readonly [number, number, number],
    rot?: readonly [number, number, number],
  ): void {
    const mesh = MeshBuilder.CreateBox('p', { width: size[0], height: size[1], depth: size[2] }, this.scene);
    this.add(group, mesh, pos, rot);
  }

  sphere(
    group: PartGroupKey,
    diameter: number,
    pos: readonly [number, number, number],
    scale?: readonly [number, number, number],
  ): void {
    const mesh = MeshBuilder.CreateSphere('p', { diameter, segments: 12 }, this.scene);
    this.add(group, mesh, pos, undefined, scale);
  }

  cone(
    group: PartGroupKey,
    dTop: number,
    dBottom: number,
    height: number,
    pos: readonly [number, number, number],
    rot?: readonly [number, number, number],
    tessellation = 8,
  ): void {
    const mesh = MeshBuilder.CreateCylinder(
      'p',
      { diameterTop: dTop, diameterBottom: dBottom, height, tessellation },
      this.scene,
    );
    this.add(group, mesh, pos, rot);
  }

  torus(
    group: PartGroupKey,
    diameter: number,
    thickness: number,
    pos: readonly [number, number, number],
    rot?: readonly [number, number, number],
  ): void {
    const mesh = MeshBuilder.CreateTorus('p', { diameter, thickness, tessellation: 24 }, this.scene);
    this.add(group, mesh, pos, rot);
  }

  readonly scene: Scene;

  constructor(scene: Scene) {
    this.scene = scene;
  }

  /** 合并每个材质组为单个网格（模板；不挂材质）。 */
  buildMerged(name: string): Partial<Record<PartGroupKey, Mesh>> {
    const out: Partial<Record<PartGroupKey, Mesh>> = {};
    for (const group of PART_GROUPS) {
      const meshes = this.parts.filter((p) => p.group === group).map((p) => p.mesh);
      if (meshes.length === 0) continue;
      const merged = Mesh.MergeMeshes(meshes, true, true);
      if (merged) {
        merged.name = `${name}-${group}`;
        merged.isPickable = false;
        out[group] = merged;
      }
    }
    return out;
  }

  disposeRemaining(): void {
    for (const p of this.parts) {
      if (!p.mesh.isDisposed()) p.mesh.dispose();
    }
    this.parts = [];
  }
}

function mergeWithMaterial(
  scene: Scene,
  meshes: Mesh[],
  name: string,
  material: StandardMaterial,
  parent?: TransformNode,
): Mesh | null {
  if (meshes.length === 0) return null;
  const merged = Mesh.MergeMeshes(meshes, true, true);
  if (!merged) return null;
  merged.name = name;
  merged.material = material;
  merged.isPickable = false;
  if (parent) merged.parent = parent;
  return merged;
}

/* ------------------------------------------------------------------ */
/* 地面纹理（一次生成，房间切换时随 ArenaBuild 释放）                         */
/* ------------------------------------------------------------------ */

/** 小型确定性随机数发生器（同一房间纹理每次生成一致）。 */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function rgba(c: Color3, alpha: number): string {
  return `rgba(${Math.round(Math.min(1, c.r) * 255)}, ${Math.round(Math.min(1, c.g) * 255)}, ${Math.round(
    Math.min(1, c.b) * 255,
  )}, ${alpha})`;
}

/**
 * 地面双贴图：漫反射是带石缝/裂纹/噪点的暗色石板，自发光贴图只画砖缝与熔炉符文。
 * 分离后环境光只照亮石面，符文仍保持高亮，不再整块地板一起“发灰”。
 */
function createFloorTextures(scene: Scene, theme: RoomTheme): { diffuse: DynamicTexture; emissive: DynamicTexture } {
  const size = 1024;
  const rnd = makeRng(theme.index * 7919 + 131);
  const diffuse = new DynamicTexture(`floor-tex-${theme.index}`, { width: size, height: size }, scene, true);
  const emissive = new DynamicTexture(`floor-glow-tex-${theme.index}`, { width: size, height: size }, scene, true);
  // Babylon 的 ICanvasRenderingContext 类型省略了部分标准 2D 上下文属性，这里按浏览器 Canvas 2D 使用
  const ctx = diffuse.getContext() as unknown as CanvasRenderingContext2D;
  const g = emissive.getContext() as unknown as CanvasRenderingContext2D;

  // ---------- 石板漫反射 ----------
  ctx.fillStyle = '#0a080a';
  ctx.fillRect(0, 0, size, size);
  const tiles = 8;
  const tile = size / tiles;
  for (let ty = 0; ty < tiles; ty++) {
    for (let tx = 0; tx < tiles; tx++) {
      const x = tx * tile;
      const y = ty * tile;
      const base = 25 + Math.floor(rnd() * 14);
      const warm = Math.floor(rnd() * 10);
      ctx.fillStyle = `rgb(${base + warm + 6}, ${base + Math.floor(warm * 0.45)}, ${base + 3})`;
      ctx.fillRect(x + 3, y + 3, tile - 6, tile - 6);
      const grad = ctx.createLinearGradient(x, y, x + tile, y + tile);
      grad.addColorStop(0, 'rgba(255,232,205,0.075)');
      grad.addColorStop(0.45, 'rgba(255,255,255,0.015)');
      grad.addColorStop(1, 'rgba(0,0,0,0.34)');
      ctx.fillStyle = grad;
      ctx.fillRect(x + 3, y + 3, tile - 6, tile - 6);
      // 交错的内嵌石框
      if ((tx + ty) % 2 === 0) {
        ctx.strokeStyle = 'rgba(0,0,0,0.32)';
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 13, y + 13, tile - 26, tile - 26);
        ctx.fillStyle = 'rgba(255,200,150,0.045)';
        ctx.fillRect(x + tile / 2 - 3, y + tile / 2 - 3, 6, 6);
      }
      // 石面裂纹
      if (rnd() < 0.5) {
        let cx2 = x + 14 + rnd() * (tile - 28);
        let cy2 = y + 12 + rnd() * (tile - 24);
        ctx.beginPath();
        ctx.moveTo(cx2, cy2);
        const segs = 2 + Math.floor(rnd() * 3);
        for (let s = 0; s < segs; s++) {
          cx2 += (rnd() - 0.5) * 44;
          cy2 += (rnd() - 0.3) * 36;
          ctx.lineTo(Math.max(x + 6, Math.min(x + tile - 6, cx2)), Math.max(y + 6, Math.min(y + tile - 6, cy2)));
        }
        ctx.strokeStyle = 'rgba(0,0,0,0.38)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
      // 砖块高光边
      ctx.strokeStyle = 'rgba(255,205,160,0.07)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x + 4, y + tile - 5);
      ctx.lineTo(x + 4, y + 4);
      ctx.lineTo(x + tile - 5, y + 4);
      ctx.stroke();
    }
  }
  // 细碎颗粒与划痕
  for (let i = 0; i < 2200; i++) {
    const px = rnd() * size;
    const py = rnd() * size;
    const a = 0.02 + rnd() * 0.06;
    ctx.fillStyle = rnd() < 0.7 ? `rgba(255,190,140,${a})` : `rgba(0,0,0,${a + 0.04})`;
    ctx.fillRect(px, py, 1 + rnd() * 2.2, 1 + rnd() * 2.2);
  }
  for (let i = 0; i < 50; i++) {
    const px = rnd() * size;
    const py = rnd() * size;
    const len = 12 + rnd() * 46;
    const ang = rnd() * Math.PI;
    ctx.strokeStyle = `rgba(255,215,180,${0.025 + rnd() * 0.045})`;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px + Math.cos(ang) * len, py + Math.sin(ang) * len);
    ctx.stroke();
  }

  // ---------- 发光贴图：砖缝 + 中央熔炉法阵 ----------
  g.fillStyle = '#000000';
  g.fillRect(0, 0, size, size);
  g.globalCompositeOperation = 'lighter';
  g.lineCap = 'round';
  const gold = PALETTE.amber;
  const frost = PALETTE.frost;
  const lineStyle = (color: string, width: number, blur: number): void => {
    g.strokeStyle = color;
    g.fillStyle = color;
    g.lineWidth = width;
    g.shadowColor = color;
    g.shadowBlur = blur;
  };
  // 石缝微光（让地面有层次但不抢戏）
  const grid = theme.gridColor;
  lineStyle(rgba(grid, 0.3), 2, 6);
  for (let i = 1; i < tiles; i++) {
    const at = i * tile + 0.5;
    g.beginPath();
    g.moveTo(at, 0);
    g.lineTo(at, size);
    g.stroke();
    g.beginPath();
    g.moveTo(0, at);
    g.lineTo(size, at);
    g.stroke();
  }
  // 外圈暖色边线（场地边界 = ARENA 18×18）
  lineStyle(rgba(gold, 0.85), 7, 18);
  g.strokeRect(12, 12, size - 24, size - 24);
  lineStyle(rgba(gold, 0.35), 2, 6);
  g.strokeRect(30, 30, size - 60, size - 60);
  // 四角熔钉
  lineStyle(rgba(gold, 0.55), 3, 12);
  for (const cx of [64, size - 64]) {
    for (const cy of [64, size - 64]) {
      g.beginPath();
      g.arc(cx, cy, 20, 0, Math.PI * 2);
      g.stroke();
      g.beginPath();
      g.arc(cx, cy, 6, 0, Math.PI * 2);
      g.fill();
    }
  }
  // 中央法阵
  const cx = size / 2;
  const cy = size / 2;
  const k = 0.62 + theme.furnaceIntensity * 0.38;
  lineStyle(rgba(gold, 0.82 * k), 6, 24);
  g.beginPath();
  g.arc(cx, cy, 296, 0, Math.PI * 2);
  g.stroke();
  lineStyle(rgba(gold, 0.5 * k), 3, 14);
  g.setLineDash([12, 16]);
  g.beginPath();
  g.arc(cx, cy, 270, 0, Math.PI * 2);
  g.stroke();
  g.setLineDash([]);
  lineStyle(rgba(PALETTE.darkRed.scale(1.35), 0.85 * k), 5, 18);
  g.beginPath();
  g.arc(cx, cy, 204, 0, Math.PI * 2);
  g.stroke();
  lineStyle(rgba(gold, 0.42 * k), 3, 12);
  g.beginPath();
  g.arc(cx, cy, 168, 0, Math.PI * 2);
  g.stroke();
  // 八条符文辐条与菱形节点
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const isCardinal = i % 2 === 0;
    lineStyle(rgba(isCardinal ? gold : frost, isCardinal ? 0.7 : 0.45), isCardinal ? 4 : 2.5, 12);
    g.beginPath();
    g.moveTo(cx + cos * 70, cy + sin * 70);
    g.lineTo(cx + cos * 288, cy + sin * 288);
    g.stroke();
    // 菱形节点（在半径 232 与 130 处交错）
    const r = i % 2 === 0 ? 232 : 130;
    const dx = cx + cos * r;
    const dy = cy + sin * r;
    g.save();
    g.translate(dx, dy);
    g.rotate(a + Math.PI / 4);
    g.strokeRect(-10, -10, 20, 20);
    g.restore();
  }
  // 中心熔炉核心
  const core = g.createRadialGradient(cx, cy, 0, cx, cy, 74);
  core.addColorStop(0, rgba(PALETTE.amberHot, 0.65 * k));
  core.addColorStop(0.45, rgba(gold, 0.3 * k));
  core.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = core;
  g.beginPath();
  g.arc(cx, cy, 74, 0, Math.PI * 2);
  g.fill();
  lineStyle(rgba(gold, 0.8 * k), 4, 14);
  g.beginPath();
  g.arc(cx, cy, 52, 0, Math.PI * 2);
  g.stroke();
  g.beginPath();
  g.arc(cx, cy, 22, 0, Math.PI * 2);
  g.stroke();
  if (theme.sigil) {
    // Boss 房：外加冰蓝封印环与八个尖角
    lineStyle(rgba(frost, 0.55), 3, 18);
    g.setLineDash([26, 18]);
    g.beginPath();
    g.arc(cx, cy, 330, 0, Math.PI * 2);
    g.stroke();
    g.setLineDash([]);
    for (let i = 0; i < 16; i++) {
      const a = (i / 16) * Math.PI * 2 + Math.PI / 16;
      lineStyle(rgba(frost, i % 2 === 0 ? 0.7 : 0.35), 3, 10);
      g.beginPath();
      g.moveTo(cx + Math.cos(a) * 310, cy + Math.sin(a) * 310);
      g.lineTo(cx + Math.cos(a) * 348, cy + Math.sin(a) * 348);
      g.stroke();
    }
  }
  g.globalCompositeOperation = 'source-over';

  diffuse.update(true);
  emissive.update(true);
  diffuse.wrapU = DynamicTexture.CLAMP_ADDRESSMODE;
  diffuse.wrapV = DynamicTexture.CLAMP_ADDRESSMODE;
  emissive.wrapU = DynamicTexture.CLAMP_ADDRESSMODE;
  emissive.wrapV = DynamicTexture.CLAMP_ADDRESSMODE;
  return { diffuse, emissive };
}

/** 墙面石砖贴图（可平铺，暗红炭火基调）。 */
function createWallTexture(scene: Scene): DynamicTexture {
  const size = 512;
  const rnd = makeRng(90210);
  const tex = new DynamicTexture('arena-wall-tex', { width: size, height: size }, scene, true);
  const ctx = tex.getContext();
  ctx.fillStyle = '#0d0a0c';
  ctx.fillRect(0, 0, size, size);
  const rows = 8;
  const cols = 4;
  const bh = size / rows;
  const bw = size / cols;
  for (let r = 0; r < rows; r++) {
    const y = r * bh;
    const offset = r % 2 === 0 ? 0 : bw / 2;
    for (let c = -1; c < cols; c++) {
      const x = c * bw + offset;
      const baseR = 34 + Math.floor(rnd() * 16);
      const baseG = 22 + Math.floor(rnd() * 8);
      const baseB = 24 + Math.floor(rnd() * 8);
      ctx.fillStyle = `rgb(${baseR}, ${baseG}, ${baseB})`;
      ctx.fillRect(x + 3, y + 3, bw - 6, bh - 6);
      const grad = ctx.createLinearGradient(x, y, x, y + bh);
      grad.addColorStop(0, 'rgba(255,180,120,0.08)');
      grad.addColorStop(0.35, 'rgba(255,255,255,0)');
      grad.addColorStop(1, 'rgba(0,0,0,0.36)');
      ctx.fillStyle = grad;
      ctx.fillRect(x + 3, y + 3, bw - 6, bh - 6);
      ctx.strokeStyle = 'rgba(255,170,110,0.09)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x + 4, y + bh - 4);
      ctx.lineTo(x + 4, y + 4);
      ctx.lineTo(x + bw - 4, y + 4);
      ctx.stroke();
      for (let p = 0; p < 10; p++) {
        const px = x + 6 + rnd() * (bw - 12);
        const py = y + 6 + rnd() * (bh - 12);
        ctx.fillStyle = rnd() < 0.55 ? 'rgba(0,0,0,0.28)' : 'rgba(255,190,130,0.07)';
        ctx.fillRect(px, py, 1 + rnd() * 3, 1 + rnd() * 2);
      }
    }
  }
  // 纵向烟熏流痕（平铺后仍连续）
  for (let i = 0; i < 14; i++) {
    const x = rnd() * size;
    const w = 8 + rnd() * 26;
    const grad = ctx.createLinearGradient(0, 0, 0, size);
    grad.addColorStop(0, 'rgba(0,0,0,0.22)');
    grad.addColorStop(0.6, 'rgba(0,0,0,0.05)');
    grad.addColorStop(1, 'rgba(0,0,0,0.18)');
    ctx.fillStyle = grad;
    ctx.fillRect(x, 0, w, size);
  }
  tex.update(true);
  tex.wrapU = DynamicTexture.WRAP_ADDRESSMODE;
  tex.wrapV = DynamicTexture.WRAP_ADDRESSMODE;
  tex.uScale = 4;
  tex.vScale = 1.2;
  return tex;
}

/** 墙旗：暗红布面 + 琥珀/霜蓝边饰 + 火焰徽记，底部燕尾缺口。 */
function createBannerTexture(scene: Scene): DynamicTexture {
  const w = 256;
  const h = 512;
  const tex = new DynamicTexture('arena-banner-tex', { width: w, height: h }, scene, true);
  const ctx = tex.getContext() as unknown as CanvasRenderingContext2D;
  ctx.clearRect(0, 0, w, h);
  const cloth = ctx.createLinearGradient(0, 0, w, h);
  cloth.addColorStop(0, '#3b1015');
  cloth.addColorStop(0.5, '#1d080c');
  cloth.addColorStop(1, '#2a0c11');
  ctx.fillStyle = cloth;
  ctx.fillRect(8, 0, w - 16, h);
  // 布褶
  for (let i = 0; i < 6; i++) {
    const x = 26 + i * 39;
    const fold = ctx.createLinearGradient(x - 10, 0, x + 12, 0);
    fold.addColorStop(0, 'rgba(0,0,0,0)');
    fold.addColorStop(0.5, 'rgba(0,0,0,0.32)');
    fold.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = fold;
    ctx.fillRect(x - 12, 0, 24, h);
  }
  // 双层边框
  ctx.strokeStyle = 'rgba(255,179,71,0.85)';
  ctx.lineWidth = 6;
  ctx.strokeRect(17, 12, w - 34, h - 28);
  ctx.strokeStyle = 'rgba(190,80,45,0.8)';
  ctx.lineWidth = 3;
  ctx.strokeRect(29, 24, w - 58, h - 52);
  // 徽记：环形日轮 + 火焰
  ctx.save();
  ctx.translate(w / 2, 188);
  ctx.strokeStyle = 'rgba(255,179,71,0.9)';
  ctx.lineWidth = 6;
  ctx.shadowColor = 'rgba(255,150,50,0.75)';
  ctx.shadowBlur = 14;
  ctx.beginPath();
  ctx.arc(0, 0, 82, 0, Math.PI * 2);
  ctx.stroke();
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(0, 0, 66, 0, Math.PI * 2);
  ctx.stroke();
  ctx.shadowBlur = 0;
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(Math.cos(a) * 86, Math.sin(a) * 86);
    ctx.lineTo(Math.cos(a) * 98, Math.sin(a) * 98);
    ctx.stroke();
  }
  const flame = ctx.createLinearGradient(0, -70, 0, 76);
  flame.addColorStop(0, '#ffd9a0');
  flame.addColorStop(0.5, '#ffb347');
  flame.addColorStop(1, '#b53a26');
  ctx.fillStyle = flame;
  ctx.beginPath();
  ctx.moveTo(0, -66);
  ctx.bezierCurveTo(30, -34, 44, 2, 34, 34);
  ctx.bezierCurveTo(28, 62, 8, 76, 0, 76);
  ctx.bezierCurveTo(-18, 62, -42, 34, -34, 4);
  ctx.bezierCurveTo(-28, -14, -12, -24, -6, -44);
  ctx.bezierCurveTo(6, -30, 12, -18, 14, -6);
  ctx.bezierCurveTo(18, -28, 12, -48, 0, -66);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = '#3b1015';
  ctx.beginPath();
  ctx.moveTo(0, -18);
  ctx.bezierCurveTo(14, 0, 20, 24, 12, 42);
  ctx.bezierCurveTo(6, 56, -6, 56, -12, 42);
  ctx.bezierCurveTo(-20, 22, -8, 6, 0, -18);
  ctx.fill();
  ctx.restore();
  // 下方符文条
  ctx.strokeStyle = 'rgba(255,179,71,0.7)';
  ctx.lineWidth = 4;
  for (let i = 0; i < 3; i++) {
    const y = 334 + i * 34;
    ctx.beginPath();
    ctx.moveTo(74, y);
    ctx.lineTo(182, y);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.moveTo(128, 304);
  ctx.lineTo(146, 322);
  ctx.lineTo(128, 340);
  ctx.lineTo(110, 322);
  ctx.closePath();
  ctx.stroke();
  // 燕尾缺口
  ctx.globalCompositeOperation = 'destination-out';
  ctx.beginPath();
  ctx.moveTo(w / 2, h - 6);
  ctx.lineTo(w - 4, h - 92);
  ctx.lineTo(w - 4, h);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(w / 2, h - 6);
  ctx.lineTo(4, h - 92);
  ctx.lineTo(4, h);
  ctx.closePath();
  ctx.fill();
  ctx.globalCompositeOperation = 'source-over';
  tex.hasAlpha = true;
  tex.update(true);
  tex.wrapU = DynamicTexture.CLAMP_ADDRESSMODE;
  tex.wrapV = DynamicTexture.CLAMP_ADDRESSMODE;
  return tex;
}

/** 径向柔光贴图（用于熔炉光晕与地面反光，叠加混合）。 */
function createRadialGlowTexture(scene: Scene, name: string, color: Color3): DynamicTexture {
  const size = 256;
  const tex = new DynamicTexture(name, { width: size, height: size }, scene, true);
  const ctx = tex.getContext();
  ctx.clearRect(0, 0, size, size);
  const grad = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grad.addColorStop(0, rgba(color, 0.95));
  grad.addColorStop(0.22, rgba(color, 0.6));
  grad.addColorStop(0.5, rgba(color, 0.22));
  grad.addColorStop(0.78, rgba(color, 0.06));
  grad.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  tex.hasAlpha = true;
  tex.update(true);
  tex.wrapU = DynamicTexture.CLAMP_ADDRESSMODE;
  tex.wrapV = DynamicTexture.CLAMP_ADDRESSMODE;
  return tex;
}

/* ------------------------------------------------------------------ */
/* 竞技场                                                                */
/* ------------------------------------------------------------------ */

export interface ArenaBuild {
  readonly root: TransformNode;
  readonly floor: Mesh;
  readonly theme: RoomTheme;
  readonly glowMaterial: StandardMaterial;
  updateFlicker(time: number): void;
  dispose(): void;
}

export function buildArena(scene: Scene, roomIndex: number, obstacles: readonly Obstacle[]): ArenaBuild {
  const theme = getRoomTheme(roomIndex);
  const root = new TransformNode(`arena-${roomIndex}`, scene);
  const { diffuse: floorTex, emissive: floorGlowTex } = createFloorTextures(scene, theme);

  const floorMat = new StandardMaterial(`floor-mat-${roomIndex}`, scene);
  floorMat.diffuseTexture = floorTex;
  floorMat.emissiveTexture = floorGlowTex;
  // 发光贴图只含石缝与法阵符文：略高于 1 的倍率让符文清晰可读并触发轻微 Bloom
  floorMat.emissiveColor = new Color3(1.45, 1.32, 1.18);
  floorMat.specularColor = new Color3(0.14, 0.11, 0.09);
  floorMat.specularPower = 56;

  const floor = MeshBuilder.CreateGround(
    'arena-floor',
    { width: ARENA.width, height: ARENA.depth, subdivisions: 1 },
    scene,
  );
  floor.material = floorMat;
  floor.isPickable = true;
  floor.parent = root;

  // 材质
  const wallTex = createWallTexture(scene);
  const wallMat = createLitMaterial(
    scene,
    `wall-mat-${roomIndex}`,
    PALETTE.charcoal.scale(1.35),
    PALETTE.darkRed,
    0.22,
  );
  wallMat.diffuseTexture = wallTex;
  wallMat.emissiveTexture = wallTex;
  wallMat.emissiveColor = new Color3(0.55, 0.42, 0.38);
  wallMat.specularColor = new Color3(0.3, 0.22, 0.18);
  wallMat.specularPower = 42;
  const obstacleBodyMat = createLitMaterial(
    scene,
    `ob-body-mat-${roomIndex}`,
    PALETTE.charcoal.scale(1.6),
    PALETTE.deepRed,
    0.15,
  );
  const obstacleAccentMat = createLitMaterial(scene, `ob-accent-mat-${roomIndex}`, PALETTE.deepRed, PALETTE.deepRed, 0.15);
  const glowMaterial = createGlowMaterial(
    scene,
    `arena-glow-${roomIndex}`,
    theme.furnaceColor,
    0.55 + theme.furnaceIntensity * 0.4,
  );
  glowMaterial.emissiveColor = theme.furnaceColor.scale(0.28 + theme.furnaceIntensity * 0.55);
  const obstacleGlowMat = createGlowMaterial(scene, `ob-glow-${roomIndex}`, theme.furnaceColor, 1);
  obstacleGlowMat.emissiveColor = theme.furnaceColor.scale(0.4 + theme.furnaceIntensity * 0.5);

  // 围墙（合并为一个深色网格）
  const wallParts: Mesh[] = [];
  const H = 7.2;
  const half = ARENA.halfSize; // 9
  const addWallBox = (w: number, h: number, d: number, x: number, y: number, z: number): void => {
    const m = MeshBuilder.CreateBox('w', { width: w, height: h, depth: d }, scene);
    m.position.set(x, y, z);
    wallParts.push(m);
  };
  // 远墙（熔炉端，z=-）、近墙（z=+）、左右墙
  addWallBox(28, H, 1.2, 0, H / 2, -(half + 1.3));
  addWallBox(28, H, 1.2, 0, H / 2, half + 1.6);
  addWallBox(1.2, H, 28, -(half + 1.3), H / 2, 0);
  addWallBox(1.2, H, 28, half + 1.3, H / 2, 0);
  // 顶部封口（深色，使仰视不露白）
  addWallBox(28, 1.0, 28, 0, 9.4, 0);
  // 回廊纵深：侧墙肋柱 + 远端拱门框 + 中段横梁
  for (const side of [-1, 1]) {
    for (const z of [-6.5, -2.2, 2.2, 6.5]) {
      addWallBox(0.9, H - 0.6, 1.0, side * (half + 0.55), (H - 0.6) / 2, z);
    }
  }
  addWallBox(1.3, H, 1.6, -2.9, H / 2, -10.1);
  addWallBox(1.3, H, 1.6, 2.9, H / 2, -10.1);
  addWallBox(8.0, 1.2, 1.6, 0, 6.55, -10.1);
  addWallBox(0.6, 7.4, 0.5, -4.4, 3.7, -9.9);
  addWallBox(0.6, 7.4, 0.5, 4.4, 3.7, -9.9);
  // ---- 顶部：井格梁 + 垂链；墙面：旗帜基座、火把托架；地面：四角碎石 ----
  for (const z of [-7.5, -4.5, -1.5, 1.5, 4.5, 7.5]) addWallBox(19.4, 0.5, 0.5, 0, 8.62, z);
  for (const x of [-4.6, 0, 4.6]) addWallBox(0.5, 0.5, 19.4, x, 8.62, 0);
  for (const side of [-1, 1]) {
    for (const z of [-4.5, 1.5]) {
      // 垂链：梁下到 5.9m，末端挂钩
      const chain = MeshBuilder.CreateCylinder('w', { diameter: 0.1, height: 2.4, tessellation: 6 }, scene);
      chain.position.set(side * 4.6, 7.2, z);
      wallParts.push(chain);
      const hook = MeshBuilder.CreateTorus('w', { diameter: 0.34, thickness: 0.07, tessellation: 12 }, scene);
      hook.position.set(side * 4.6, 5.85, z);
      hook.rotation.x = Math.PI / 2;
      wallParts.push(hook);
    }
    for (const z of [-4.35, 0, 4.35]) {
      // 旗帜下的石基座（奇数房间中段无旗，基座保留以维持节奏）
      addWallBox(0.7, 1.5, 1.3, side * (half + 0.5), 0.75, z);
      addWallBox(0.9, 0.18, 1.5, side * (half + 0.5), 1.59, z);
    }
    for (const z of [-8.2, 8.2]) {
      // 火把托架：斜出的铁臂
      addWallBox(0.6, 0.1, 0.1, side * (half + 0.4), 3.25, z);
      addWallBox(0.1, 0.4, 0.1, side * (half + 0.25), 3.45, z);
    }
  }
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      // 四角碎石堆：三块错位的矮石，贴墙角不进入战斗区
      const rubble = [
        [1.1, 0.55, 0.9, 8.1, 0.27, 8.1, 0.3],
        [0.7, 0.4, 0.6, 7.6, 0.2, 8.3, -0.5],
        [0.6, 0.9, 0.5, 8.35, 0.45, 7.5, 0.9],
      ] as const;
      for (const [w, h, d, x, y, z, ry] of rubble) {
        const m = MeshBuilder.CreateBox('w', { width: w, height: h, depth: d }, scene);
        m.position.set(sx * x, y, sz * z);
        m.rotation.y = ry * sx * sz;
        wallParts.push(m);
      }
    }
  }
  const walls = mergeWithMaterial(scene, wallParts, 'arena-walls', wallMat, root);

  // 发光条带：侧墙竖缝 + 熔炉门面 + 顶部横带（合并为一个发光网格）
  const glowParts: Mesh[] = [];
  const addGlowBox = (w: number, h: number, d: number, x: number, y: number, z: number): void => {
    const m = MeshBuilder.CreateBox('g', { width: w, height: h, depth: d }, scene);
    m.position.set(x, y, z);
    glowParts.push(m);
  };
  // ---- 墙面装饰：暗红旗帜、熔炉与火盆的叠加光晕 ----
  const bannerTex = createBannerTexture(scene);
  const bannerMat = new StandardMaterial(`arena-banner-mat-${roomIndex}`, scene);
  bannerMat.diffuseColor = new Color3(1, 1, 1);
  bannerMat.diffuseTexture = bannerTex;
  bannerMat.emissiveColor = new Color3(0.16, 0.09, 0.07);
  bannerMat.specularColor = Color3.Black();
  bannerMat.opacityTexture = bannerTex;
  bannerMat.disableLighting = false;
  bannerMat.backFaceCulling = false;
  const bannerPlanes: Mesh[] = [];
  const addBanner = (w: number, h: number, x: number, y: number, z: number, ry: number): void => {
    const p = MeshBuilder.CreatePlane('arena-banner', { width: w, height: h }, scene);
    p.position.set(x, y, z);
    p.rotation.y = ry;
    p.material = bannerMat;
    p.isPickable = false;
    p.parent = root;
    bannerPlanes.push(p);
  };
  const sideBannerZ = [-4.35, 0, 4.35];
  for (let si = 0; si < 2; si++) {
    const side = si === 0 ? -1 : 1;
    for (const z of sideBannerZ) {
      // 奇数房间省略中段旗帜，避免整面墙过于密集
      if (z === 0 && theme.index % 2 === 1) continue;
      addBanner(1.55, 3.25, side * (half + 0.61), 4.2, z, side === -1 ? Math.PI / 2 : -Math.PI / 2);
      addGlowBox(0.07, 0.07, 1.82, side * (half + 0.55), 5.88, z); // 悬挂横杆
    }
  }
  addBanner(1.7, 3.5, -5.5, 4.35, -9.64, 0);
  addBanner(1.7, 3.5, 5.5, 4.35, -9.64, 0);
  addGlowBox(1.95, 0.07, 0.07, -5.5, 6.14, -9.58);
  addGlowBox(1.95, 0.07, 0.07, 5.5, 6.14, -9.58);
  addBanner(1.6, 3.2, -5.2, 4.35, 9.94, Math.PI);
  addBanner(1.6, 3.2, 5.2, 4.35, 9.94, Math.PI);

  const haloTex = createRadialGlowTexture(
    scene,
    `arena-halo-tex-${roomIndex}`,
    theme.furnaceColor,
  );
  const haloMat = new StandardMaterial(`arena-halo-mat-${roomIndex}`, scene);
  haloMat.disableLighting = true;
  haloMat.diffuseColor = Color3.Black();
  haloMat.specularColor = Color3.Black();
  haloMat.emissiveTexture = haloTex;
  haloMat.opacityTexture = haloTex;
  haloMat.emissiveColor = theme.furnaceColor.scale(0.3 + theme.furnaceIntensity * 0.14);
  haloMat.alphaMode = Constants.ALPHA_ADD;
  haloMat.backFaceCulling = false;
  haloMat.disableDepthWrite = true;
  const haloPlanes: Mesh[] = [];
  const addHalo = (size: number, x: number, y: number, z: number, horizontal = false): void => {
    const p = MeshBuilder.CreatePlane('arena-halo', { size }, scene);
    p.position.set(x, y, z);
    if (horizontal) p.rotation.x = Math.PI / 2;
    else p.billboardMode = Mesh.BILLBOARDMODE_ALL;
    p.material = haloMat;
    p.isPickable = false;
    p.parent = root;
    haloPlanes.push(p);
  };
  // 熔炉门巨大竖向光晕 + 地面中心反光
  addHalo(9.5, 0, 3.1, -9.18);
  addHalo(7.5, 0, 0.03, 0, true);
  // 火盆周围的小光晕（随障碍物位置生成）
  for (let i = 0; i < obstacles.length; i++) {
    const ob = obstacles[i] as Obstacle;
    const style = roomIndex === 6 ? i % 2 : (roomIndex + i) % 3;
    if (style === 1) addHalo(2.1, ob.x, 1.55, ob.z);
  }
  for (const side of [-1, 1]) {
    for (const z of [-4.4, 0, 4.4, 8.2]) {
      addGlowBox(0.08, 4.4, 0.22, side * (half + 0.68), 2.6, z);
    }
    addGlowBox(0.1, 0.16, 26, side * (half + 0.68), 5.6, 0);
  }
  // 熔炉门面：两层发光板 + 竖向炉栅
  addGlowBox(4.6, 5.4, 0.12, 0, 2.9, -9.55);
  addGlowBox(3.2, 0.3, 0.2, 0, 0.5, -9.4);
  for (let i = -2; i <= 2; i++) addGlowBox(0.16, 5.2, 0.2, i * 0.85, 2.9, -9.38);
  addGlowBox(7.6, 0.16, 0.2, 0, 6.0, -9.4);
  // 近墙（入口侧）一道暗红门槛光带
  addGlowBox(6.4, 0.14, 0.12, 0, 0.2, half + 0.98);
  // ---- 火把火焰、垂链挂钩余烬、墙脚灯带、远墙两侧竖光带、近墙旗帜横杆 ----
  for (const side of [-1, 1]) {
    for (const z of [-8.2, 8.2]) {
      addGlowBox(0.26, 0.46, 0.26, side * (half + 0.25), 3.9, z);
      addGlowBox(0.14, 0.7, 0.14, side * (half + 0.25), 4.1, z);
    }
    for (const z of [-4.5, 1.5]) addGlowBox(0.14, 0.14, 0.14, side * 4.6, 5.62, z);
    addGlowBox(0.1, 0.07, 26, side * (half + 0.68), 0.38, 0);
    addGlowBox(0.14, 5.2, 0.12, side * 6.6, 2.9, -9.55);
    addGlowBox(1.95, 0.07, 0.07, side * 5.2, 6.0, half + 1.28);
    // 地面裂缝：贴墙的赤热熔缝（随机节奏、不进战斗区）
    for (const [z, len] of [[-6.3, 2.6], [-1.2, 1.8], [3.4, 2.2], [7.1, 1.4]] as const) {
      addGlowBox(0.1, 0.02, len, side * (half - 0.9), 0.012, z);
      addGlowBox(len * 0.6, 0.02, 0.1, side * (half - 1.3), 0.012, z + len * 0.35);
    }
  }
  // 顶部中央发光环（梁下悬挂的吊灯环）
  const crown = MeshBuilder.CreateTorus('g', { diameter: 6.2, thickness: 0.12, tessellation: 36 }, scene);
  crown.position.set(0, 8.3, 0);
  glowParts.push(crown);
  const crownInner = MeshBuilder.CreateTorus('g', { diameter: 4.6, thickness: 0.07, tessellation: 32 }, scene);
  crownInner.position.set(0, 8.55, 0);
  glowParts.push(crownInner);
  const glow = mergeWithMaterial(scene, glowParts, 'arena-glow', glowMaterial, root);
  // 火把光晕（叠加平面，随火把位置）
  for (const side of [-1, 1]) {
    for (const z of [-8.2, 8.2]) addHalo(2.2, side * (half + 0.3), 3.95, z);
  }

  // 障碍物：同材质件合并（最多 2 个网格：body+accent 合并为受光网格，glow 合并为发光网格）
  const obBodyParts: Mesh[] = [];
  const obAccentParts: Mesh[] = [];
  const obGlowParts: Mesh[] = [];
  for (let i = 0; i < obstacles.length; i++) {
    const ob = obstacles[i] as Obstacle;
    const style = roomIndex === 6 ? i % 2 : (roomIndex + i) % 3;
    if (style === 0) {
      // 立柱：底部基座 + 柱身 + 顶部发光环
      const base = MeshBuilder.CreateCylinder('ob', { diameter: ob.r * 1.9, height: 0.32, tessellation: 12 }, scene);
      base.position.set(ob.x, 0.16, ob.z);
      obAccentParts.push(base);
      const shaft = MeshBuilder.CreateCylinder(
        'ob',
        { diameterTop: ob.r * 1.36, diameterBottom: ob.r * 1.6, height: 3.4, tessellation: 12 },
        scene,
      );
      shaft.position.set(ob.x, 1.9, ob.z);
      obBodyParts.push(shaft);
      const cap = MeshBuilder.CreateCylinder('ob', { diameter: ob.r * 1.8, height: 0.26, tessellation: 12 }, scene);
      cap.position.set(ob.x, 3.62, ob.z);
      obAccentParts.push(cap);
      const ring = MeshBuilder.CreateTorus('ob', { diameter: ob.r * 1.62, thickness: 0.09, tessellation: 20 }, scene);
      ring.position.set(ob.x, 3.05, ob.z);
      obGlowParts.push(ring);
    } else if (style === 1) {
      // 火盆：三足基座 + 炉盘 + 悬空火芯（发光）
      const stand = MeshBuilder.CreateCylinder(
        'ob',
        { diameterTop: ob.r * 0.9, diameterBottom: ob.r * 1.5, height: 0.9, tessellation: 10 },
        scene,
      );
      stand.position.set(ob.x, 0.45, ob.z);
      obAccentParts.push(stand);
      const bowl = MeshBuilder.CreateCylinder('ob', { diameter: ob.r * 1.3, height: 0.3, tessellation: 12 }, scene);
      bowl.position.set(ob.x, 1.0, ob.z);
      obBodyParts.push(bowl);
      const flame = MeshBuilder.CreateSphere('ob', { diameter: ob.r * 1.05, segments: 8 }, scene);
      flame.position.set(ob.x, 1.48, ob.z);
      flame.scaling.set(0.8, 1.25, 0.8);
      obGlowParts.push(flame);
      const halo = MeshBuilder.CreateTorus('ob', { diameter: ob.r * 1.5, thickness: 0.06, tessellation: 18 }, scene);
      halo.position.set(ob.x, 1.18, ob.z);
      obGlowParts.push(halo);
    } else {
      // 熔渣块：斜切方体 + 裂纹光条
      const block = MeshBuilder.CreateBox(
        'ob',
        { width: ob.r * 1.55, height: 1.25, depth: ob.r * 1.45 },
        scene,
      );
      block.position.set(ob.x, 0.625, ob.z);
      block.rotation.y = 0.45 + i * 0.7;
      obAccentParts.push(block);
      const slab = MeshBuilder.CreateBox(
        'ob',
        { width: ob.r * 1.2, height: 0.22, depth: ob.r * 1.1 },
        scene,
      );
      slab.position.set(ob.x, 1.36, ob.z);
      slab.rotation.y = -0.3 + i;
      obBodyParts.push(slab);
      const crack = MeshBuilder.CreateBox('ob', { width: 0.1, height: 0.9, depth: 0.1 }, scene);
      crack.position.set(ob.x + 0.22, 0.6, ob.z + ob.r * 0.76);
      obGlowParts.push(crack);
      const crack2 = MeshBuilder.CreateBox('ob', { width: 0.1, height: 0.7, depth: 0.1 }, scene);
      crack2.position.set(ob.x - ob.r * 0.42, 0.55, ob.z + ob.r * 0.55);
      obGlowParts.push(crack2);
    }
  }
  const obAccent = mergeWithMaterial(scene, obAccentParts, 'obstacles-accent', obstacleAccentMat, root);
  const obBody = mergeWithMaterial(scene, obBodyParts, 'obstacles-body', obstacleBodyMat, root);
  const obGlow = mergeWithMaterial(scene, obGlowParts, 'obstacles-glow', obstacleGlowMat, root);

  const baseGlow = glowMaterial.emissiveColor.clone();
  const baseObGlow = obstacleGlowMat.emissiveColor.clone();
  const baseHaloGlow = haloMat.emissiveColor.clone();
  let disposed = false;

  return {
    root,
    floor,
    theme,
    glowMaterial,
    updateFlicker(time: number): void {
      const k = 0.86 + 0.14 * Math.sin(time * 5.1) + 0.05 * Math.sin(time * 11.7 + 1.3);
      glowMaterial.emissiveColor = baseGlow.scale(k);
      obstacleGlowMat.emissiveColor = baseObGlow.scale(0.86 + 0.14 * Math.sin(time * 6.3 + 0.4));
      haloMat.emissiveColor = baseHaloGlow.scale(0.82 + 0.18 * Math.sin(time * 3.7 + 0.5));
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const p of bannerPlanes) p.dispose();
      for (const p of haloPlanes) p.dispose();
      root.dispose(false, false);
      floorTex.dispose();
      floorGlowTex.dispose();
      floorMat.dispose();
      wallTex.dispose();
      wallMat.dispose();
      bannerTex.dispose();
      bannerMat.dispose();
      haloTex.dispose();
      haloMat.dispose();
      obstacleBodyMat.dispose();
      obstacleAccentMat.dispose();
      glowMaterial.dispose();
      obstacleGlowMat.dispose();
      walls?.dispose();
      glow?.dispose();
      obAccent?.dispose();
      obBody?.dispose();
      obGlow?.dispose();
      root.dispose();
    },
  };
}

/* ------------------------------------------------------------------ */
/* 敌人模板与实例                                                        */
/* ------------------------------------------------------------------ */

/** 各敌人血量条 / 伤害数字使用的视觉顶部高度（米）。 */
export const ENEMY_TOPS: Record<EnemyKind, number> = {
  stalker: 1.3,
  cinder: 2.55,
  warden: 2.7,
  boss: 4.3,
};

/** 悬浮类敌人的视觉悬浮高度（cinder）。 */
export const ENEMY_HOVER: Record<EnemyKind, number> = {
  stalker: 0,
  cinder: 0.16,
  warden: 0,
  boss: 0,
};

function buildStalker(kit: PartKit): void {
  // 低伏前倾的烬猎犬：椭球躯体 + 流线头颈 + 锥形四肢，背脊与尾尖带余烬
  kit.sphere('accent', 0.78, [0, 0.54, 0.02], [0.92, 0.8, 1.62]); // 躯干
  kit.sphere('accent', 0.52, [0, 0.7, 0.58], [0.88, 0.86, 1.12]); // 颈胸
  kit.cone('accent', 0.02, 0.3, 0.5, [0, 0.62, 0.93], [Math.PI / 2 + 0.22, 0, 0], 8); // 长吻
  kit.sphere('accent', 0.46, [0, 0.74, 0.68], [0.95, 0.78, 0.88]); // 头骨
  // 炭黑背甲：前肩甲 + 后臀甲
  kit.sphere('body', 0.6, [0, 0.84, 0.24], [1.02, 0.5, 1.08]); // 肩甲
  kit.sphere('body', 0.62, [0, 0.8, -0.38], [0.94, 0.55, 0.92]); // 臀甲
  kit.sphere('body', 0.42, [0, 0.86, -0.02], [0.72, 0.34, 1.25]); // 脊甲
  // 四肢：上粗下细的炭黑甲腿 + 暗红爪
  for (const s of [-1, 1]) {
    kit.cone('body', 0.17, 0.22, 0.52, [s * 0.29, 0.3, 0.36], [0.16, 0, s * 0.06], 8);
    kit.cone('accent', 0.2, 0.14, 0.12, [s * 0.3, 0.07, 0.42], undefined, 8); // 前爪
    kit.sphere('glow', 0.11, [s * 0.3, 0.5, 0.38], [1, 0.7, 0.8]); // 前膝余烬
    kit.cone('body', 0.17, 0.25, 0.56, [s * 0.29, 0.32, -0.36], [-0.2, 0, s * 0.06], 8);
    kit.cone('accent', 0.2, 0.14, 0.12, [s * 0.3, 0.07, -0.43], undefined, 8); // 后爪
    kit.sphere('glow', 0.1, [s * 0.3, 0.52, -0.38], [1, 0.7, 0.8]); // 后膝余烬
  }
  // 颈部余烬环 + 背脊四根发光棘刺
  kit.torus('glow', 0.66, 0.045, [0, 0.7, 0.48], [Math.PI / 2 - 0.25, 0, 0]);
  kit.cone('glow', 0.0, 0.13, 0.38, [0, 0.98, 0.24], [-0.42, 0, 0], 6);
  kit.cone('glow', 0.0, 0.14, 0.42, [0, 1.0, 0.0], [-0.52, 0, 0], 6);
  kit.cone('glow', 0.0, 0.13, 0.36, [0, 0.96, -0.24], [-0.64, 0, 0], 6);
  kit.cone('glow', 0.0, 0.11, 0.3, [0, 0.88, -0.5], [-0.82, 0, 0], 6);
  // 尾：两段渐细 + 发光尾尖
  kit.cone('accent', 0.14, 0.18, 0.44, [0, 0.64, -0.82], [-1.16, 0, 0], 8);
  kit.cone('accent', 0.05, 0.14, 0.4, [0, 0.77, -1.12], [-1.42, 0, 0], 8);
  kit.sphere('glow', 0.11, [0, 0.93, -1.28]);
  // 发光双眼（嵌在头骨两侧）与吻端余烬
  kit.sphere('glow', 0.1, [-0.13, 0.77, 0.86], [1, 0.62, 0.7]);
  kit.sphere('glow', 0.1, [0.13, 0.77, 0.86], [1, 0.62, 0.7]);
  kit.sphere('glow', 0.1, [0, 0.6, 1.1], [1, 0.35, 1.4]);
  // 张开的下颚与獠牙：让头部读成「猎犬」而不是一颗球
  kit.box('accent', [0.3, 0.09, 0.34], [0, 0.5, 0.9], [0.22, 0, 0]);
  for (const s of [-1, 1]) {
    kit.cone('glow', 0.0, 0.05, 0.16, [s * 0.1, 0.52, 1.06], [Math.PI, 0, 0], 5);
    kit.cone('glow', 0.0, 0.04, 0.12, [s * 0.16, 0.54, 0.98], [Math.PI, 0, 0], 5);
  }
  // 向后掠的头角 + 背脊刀：拉长剪影
  kit.cone('body', 0.02, 0.14, 0.56, [-0.24, 0.9, 0.5], [-1.0, 0, 0.45], 6);
  kit.cone('body', 0.02, 0.14, 0.56, [0.24, 0.9, 0.5], [-1.0, 0, -0.45], 6);
  kit.box('body', [0.04, 0.2, 0.9], [0, 1.0, -0.08], [0.12, 0, 0]);
  // 侧腹肋甲 ×3 与腿部余烬血管
  for (const s of [-1, 1]) {
    for (let i = 0; i < 3; i++) {
      kit.box('body', [0.05, 0.26, 0.09], [s * 0.6, 0.56, 0.24 - i * 0.26], [0, 0, s * 0.32]);
    }
    kit.box('glow', [0.03, 0.28, 0.03], [s * 0.36, 0.3, 0.4], [0.16, 0, s * 0.1]);
    kit.box('glow', [0.03, 0.3, 0.03], [s * 0.36, 0.32, -0.4], [-0.2, 0, s * 0.1]);
  }
  // 尾刺
  kit.cone('glow', 0.0, 0.08, 0.2, [0, 0.78, -0.92], [-0.6, 0, 0], 5);
  kit.cone('glow', 0.0, 0.07, 0.18, [0, 0.88, -1.12], [-0.9, 0, 0], 5);
}

function buildCinder(kit: PartKit): void {
  // 悬浮余烬法师：分层长袍 + 兜帽 + 胸口悬空火核 + 环绕法环
  kit.cone('accent', 0.26, 0.96, 1.18, [0, 0.66, 0], undefined, 12); // 长袍下摆
  kit.cone('body', 0.68, 0.42, 0.42, [0, 1.32, 0], undefined, 12); // 腰封
  kit.sphere('body', 0.66, [0, 1.5, -0.02], [1.06, 0.85, 0.78]); // 胸肩
  kit.torus('accent', 0.94, 0.12, [0, 1.62, 0], [0.16, 0, 0]); // 披肩环
  // 兜帽与尖顶：外层暗红、内层炭黑、面部阴影
  kit.sphere('accent', 0.56, [0, 1.86, 0.0], [0.98, 1.08, 0.95]); // 兜帽
  kit.sphere('body', 0.4, [0, 1.84, 0.13], [0.95, 1.02, 0.62]); // 面部阴影
  kit.cone('accent', 0.03, 0.38, 0.56, [0, 2.15, -0.12], [0.52, 0, 0], 10); // 尖帽
  kit.sphere('accent', 0.06, [0, 2.34, -0.36]); // 帽尖垂珠
  // 披风背片：两片斜向下的布片
  kit.box('accent', [0.5, 0.82, 0.07], [0, 1.3, -0.3], [0.18, 0, 0]);
  kit.box('accent', [0.3, 0.54, 0.06], [0, 0.92, -0.36], [0.34, 0, 0]);
  // 胸口悬空火核与两道交叉法环
  kit.sphere('glow', 0.34, [0, 1.36, 0.36]);
  kit.torus('glow', 0.58, 0.045, [0, 1.36, 0.36], [Math.PI / 2, 0, 0]);
  kit.torus('glow', 0.82, 0.035, [0, 1.36, 0.34], [Math.PI / 2 - 0.42, 0, 0.22]);
  kit.torus('glow', 0.72, 0.03, [0, 1.36, 0.34], [Math.PI / 2 + 0.32, 0, -0.3]);
  // 兜帽中的两点余烬眼
  kit.sphere('glow', 0.09, [-0.09, 1.87, 0.25], [1.15, 0.55, 0.6]);
  kit.sphere('glow', 0.09, [0.09, 1.87, 0.25], [1.15, 0.55, 0.6]);
  // 宽袖与悬浮余烬手掌
  kit.cone('accent', 0.2, 0.34, 0.62, [-0.48, 1.36, 0.12], [0.24, 0, -0.52], 10);
  kit.cone('accent', 0.2, 0.34, 0.62, [0.48, 1.36, 0.12], [0.24, 0, 0.52], 10);
  kit.sphere('glow', 0.16, [-0.64, 1.08, 0.26]);
  kit.sphere('glow', 0.16, [0.64, 1.08, 0.26]);
  // 浮空残焰：底部倒锥 + 发光余烬团 + 环
  kit.cone('body', 0.5, 0.14, 0.34, [0, 0.06, 0], [Math.PI, 0, 0], 10);
  kit.sphere('glow', 0.36, [0, 0.12, 0], [1, 0.72, 1]);
  kit.torus('glow', 0.82, 0.035, [0, 0.1, 0], [Math.PI / 2, 0, 0]);
  // 兜帽前檐 + 肩刺：压住面部阴影，让轮廓更尖锐
  kit.torus('accent', 1.02, 0.08, [0, 1.9, 0.08], [Math.PI / 2 - 0.3, 0, 0]);
  kit.cone('accent', 0.0, 0.16, 0.5, [-0.6, 1.9, -0.05], [0.1, 0, 0.45], 6);
  kit.cone('accent', 0.0, 0.16, 0.5, [0.6, 1.9, -0.05], [0.1, 0, -0.45], 6);
  // 袍摆分层：中层罩袍 + 下摆硬边环 + 前腰垂坠
  kit.cone('body', 0.52, 0.78, 0.56, [0, 0.98, 0], undefined, 12);
  kit.torus('accent', 0.98, 0.05, [0, 0.09, 0], [Math.PI / 2, 0, 0]);
  for (let i = -1; i <= 1; i++) kit.cone('accent', 0.02, 0.08, 0.5, [i * 0.16, 0.78, 0.4], [0.18, 0, 0], 5);
  // 胸前挂坠链 + 环绕火核的 8 枚余烬法印
  kit.box('body', [0.03, 0.26, 0.03], [0, 1.3, 0.46]);
  kit.sphere('glow', 0.09, [0, 1.14, 0.46]);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    kit.sphere('glow', 0.09, [Math.cos(a) * 1.0, 1.36 + Math.sin(a) * 0.62, 0.36]);
  }
}

function buildWarden(kit: PartKit): void {
  // 灰烬盾卫：圆润重甲 + 腰裙 + 圆盾，面向 +Z
  // 腿与战靴
  for (const s of [-1, 1]) {
    kit.cone('body', 0.32, 0.38, 0.74, [s * 0.28, 0.45, 0], undefined, 10);
    kit.sphere('accent', 0.42, [s * 0.28, 0.11, 0.07], [1.0, 0.58, 1.5]);
    kit.sphere('glow', 0.12, [s * 0.28, 0.5, 0.2], [1.1, 0.62, 0.6]); // 膝缝余烬
  }
  // 裙甲与腰带
  kit.cone('accent', 0.78, 1.16, 0.58, [0, 0.95, 0], undefined, 12);
  kit.torus('accent', 1.02, 0.12, [0, 1.12, 0]);
  kit.sphere('glow', 0.16, [0, 1.12, 0.5], [1.2, 1.0, 0.5]); // 腰带扣余烬
  // 躯干与胸甲
  kit.sphere('body', 1.02, [0, 1.52, 0], [1.1, 1.04, 0.82]);
  kit.sphere('accent', 0.9, [0, 1.58, 0.08], [1.02, 0.86, 0.8]);
  kit.box('glow', [0.06, 0.48, 0.08], [0, 1.56, 0.46]); // 胸甲中央熔缝
  // 肩甲与霜蓝包边
  for (const s of [-1, 1]) {
    kit.sphere('accent', 0.68, [s * 0.68, 1.86, 0], [1.0, 0.82, 0.98]);
    kit.sphere('body', 0.5, [s * 0.62, 1.84, 0], [1.0, 0.8, 0.95]);
    kit.torus('glow', 0.6, 0.035, [s * 0.78, 1.86, 0], [0, 0, Math.PI / 2]);
  }
  // 头盔、眉脊与余烬目缝
  kit.sphere('body', 0.52, [0, 2.08, 0.04], [0.94, 1.08, 0.96]);
  kit.box('accent', [0.62, 0.1, 0.46], [0, 2.18, 0.1]);
  // 面甲霜蓝目缝（替代两点余烬眼：灰烬盾卫的目光是冰的）+ 头盔角 + 顶羽
  kit.box('gem', [0.44, 0.055, 0.1], [0, 2.07, 0.42]);
  kit.cone('accent', 0.0, 0.16, 0.5, [-0.38, 2.3, 0.02], [0.25, 0, 0.6], 6);
  kit.cone('accent', 0.0, 0.16, 0.5, [0.38, 2.3, 0.02], [0.25, 0, -0.6], 6);
  kit.box('accent', [0.08, 0.3, 0.46], [0, 2.5, -0.1], [0.35, 0, 0]);
  // 裙甲锁子垂片 ×6、护膝、披风
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    kit.box('body', [0.16, 0.3, 0.04], [Math.cos(a) * 0.74, 0.5, Math.sin(a) * 0.74], [0, Math.PI / 2 - a, 0]);
  }
  for (const s of [-1, 1]) kit.sphere('body', 0.34, [s * 0.28, 0.52, 0.26], [1, 0.9, 0.7]);
  kit.box('accent', [0.9, 1.05, 0.06], [0, 1.35, -0.5], [0.14, 0, 0]);
  kit.cone('accent', 0.04, 0.24, 0.34, [0, 2.42, -0.02], [0, 0, 0], 8); // 头盔顶脊
  // 左臂（持盾）与右臂
  kit.cone('body', 0.3, 0.36, 0.8, [-0.7, 1.42, 0.05], [0.06, 0, 0.1], 10);
  kit.sphere('accent', 0.36, [-0.72, 1.02, 0.12], [1, 0.9, 1.05]); // 左护手
  kit.cone('body', 0.32, 0.4, 0.78, [0.7, 1.42, 0.08], [0.16, 0, -0.08], 10);
  kit.sphere('accent', 0.4, [0.7, 1.04, 0.18], [1, 0.9, 1.05]); // 右护手
  // 巨型圆盾（面向 +Z）：暗红盾面 + 发光外环/内环 + 十字徽记 + 中央盾凸
  kit.sphere('accent', 1.22, [0, 1.18, 0.54], [1.0, 1.0, 0.2]);
  kit.torus('glow', 1.22, 0.07, [0, 1.18, 0.65], [Math.PI / 2, 0, 0]);
  kit.torus('glow', 0.8, 0.035, [0, 1.18, 0.66], [Math.PI / 2, 0, 0]);
  kit.box('glow', [0.07, 0.92, 0.06], [0, 1.18, 0.65]);
  kit.box('glow', [0.92, 0.07, 0.06], [0, 1.18, 0.65]);
  kit.sphere('glow', 0.22, [0, 1.18, 0.68], [1, 1, 0.55]);
  // 盾面铆钉（四枚）
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) kit.sphere('glow', 0.08, [sx * 0.42, 1.18 + sy * 0.42, 0.66]);
  }
  // 盾缘霜蓝铆钉 ×8 + 盾凸封印环（与地面封印同色：正面是封死的）
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    kit.sphere('gem', 0.07, [Math.cos(a) * 1.08, 1.18 + Math.sin(a) * 1.08, 0.68]);
  }
  kit.torus('gem', 0.5, 0.03, [0, 1.18, 0.69], [Math.PI / 2, 0, 0]);
  // 右手凸缘锤：握柄 + 锤头 + 六棱凸缘
  kit.cone('body', 0.1, 0.12, 0.86, [0.74, 0.84, 0.5], [Math.PI / 2 + 0.5, 0, 0], 8);
  kit.sphere('accent', 0.46, [0.74, 0.58, 0.92]);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    kit.cone('body', 0.0, 0.14, 0.22, [0.74 + Math.cos(a) * 0.28, 0.58 + Math.sin(a) * 0.28, 0.92], [0, 0, a - Math.PI / 2], 5);
  }
  // 背后发光裂纹（朝 -Z）
  kit.box('glow', [0.07, 0.72, 0.06], [-0.18, 1.52, -0.4], [0, 0, 0.28]);
  kit.box('glow', [0.07, 0.56, 0.06], [0.14, 1.8, -0.4], [0, 0, -0.34]);
  kit.box('glow', [0.07, 0.4, 0.06], [0.22, 1.18, -0.4], [0, 0, 0.45]);
}

function buildBoss(kit: PartKit): void {
  // 熔炉典狱长：约 4m 的圆润重甲巨像，胸口熔炉核心、肩部余烬环、右手巨型熔锤
  // 足部、胫甲、膝部余烬
  for (const s of [-1, 1]) {
    kit.sphere('accent', 0.76, [s * 0.58, 0.16, 0.12], [1.02, 0.5, 1.62]);
    kit.cone('body', 0.54, 0.7, 1.06, [s * 0.58, 0.68, 0], undefined, 12);
    kit.sphere('glow', 0.22, [s * 0.58, 0.5, 0.36], [1.15, 0.55, 0.6]);
  }
  // 裙甲与腰封
  kit.cone('accent', 1.06, 1.82, 0.86, [0, 1.28, 0], undefined, 14);
  kit.sphere('body', 0.62, [0, 1.16, 0.52], [0.78, 1.05, 0.55]);
  kit.torus('accent', 1.66, 0.16, [0, 1.62, 0]);
  // 躯干与胸甲
  kit.sphere('accent', 1.94, [0, 2.28, 0], [1.05, 1.02, 0.84]);
  kit.sphere('body', 1.38, [0, 2.3, 0.2], [1.08, 0.9, 0.62]);
  kit.torus('accent', 1.56, 0.18, [0, 2.88, 0]);
  // 胸口熔炉核心与三道法环
  kit.sphere('glow', 0.64, [0, 2.22, 0.8], [1, 1, 0.5]);
  kit.torus('glow', 1.0, 0.1, [0, 2.22, 0.8], [Math.PI / 2, 0, 0]);
  kit.torus('glow', 1.32, 0.055, [0, 2.22, 0.78], [Math.PI / 2, 0, 0.785]);
  kit.torus('glow', 1.62, 0.04, [0, 2.22, 0.72], [Math.PI / 2, 0, 0]);
  // 腹部熔炉格栅
  kit.box('glow', [0.68, 0.075, 0.09], [0, 1.58, 0.66]);
  kit.box('glow', [0.62, 0.075, 0.09], [0, 1.42, 0.66]);
  kit.box('glow', [0.52, 0.075, 0.09], [0, 1.26, 0.66]);
  // 巨型肩甲与霜蓝包边
  for (const s of [-1, 1]) {
    kit.sphere('accent', 1.14, [s * 1.36, 2.75, 0], [1, 0.9, 1.04]);
    kit.sphere('body', 0.9, [s * 1.32, 2.72, 0], [1, 0.86, 1.0]);
    kit.torus('glow', 1.04, 0.06, [s * 1.5, 2.75, 0], [0, 0, Math.PI / 2]);
  }
  // 肩部熔角（外大内小）
  kit.cone('body', 0.0, 0.32, 0.72, [-1.66, 3.28, -0.02], [0, 0, 0.46], 8);
  kit.cone('body', 0.0, 0.32, 0.72, [1.66, 3.28, -0.02], [0, 0, -0.46], 8);
  kit.cone('glow', 0.0, 0.14, 0.5, [-1.22, 3.36, 0.05], [0, 0, 0.18], 6);
  kit.cone('glow', 0.0, 0.14, 0.5, [1.22, 3.36, 0.05], [0, 0, -0.18], 6);
  // 头部、眉甲、发光目镜与竖缝
  kit.sphere('body', 0.84, [0, 3.22, 0.04], [1.0, 1.08, 0.96]);
  kit.box('accent', [0.9, 0.14, 0.66], [0, 3.48, 0.06]); // 眉甲
  kit.sphere('glow', 0.19, [-0.17, 3.24, 0.4], [1.15, 0.6, 0.6]); // 左目
  kit.sphere('glow', 0.19, [0.17, 3.24, 0.4], [1.15, 0.6, 0.6]); // 右目
  kit.box('glow', [0.075, 0.42, 0.08], [0, 3.16, 0.41]); // 面罩竖缝
  kit.sphere('glow', 0.12, [0, 3.02, 0.42], [1, 0.55, 0.6]);
  // 角冠（四根，外暗红内余烬）
  kit.cone('accent', 0.0, 0.26, 0.92, [-0.42, 3.86, -0.02], [0, 0, 0.36], 8);
  kit.cone('accent', 0.0, 0.26, 0.92, [0.42, 3.86, -0.02], [0, 0, -0.36], 8);
  kit.cone('glow', 0.0, 0.13, 0.62, [-0.16, 3.8, 0.1], [0, 0, 0.14], 6);
  kit.cone('glow', 0.0, 0.13, 0.62, [0.16, 3.8, 0.1], [0, 0, -0.14], 6);
  // 左臂与重甲护手
  kit.cone('body', 0.58, 0.68, 1.24, [-1.38, 2.0, 0.06], [0.06, 0, 0.04], 12);
  kit.sphere('accent', 0.62, [-1.38, 1.38, 0.08], [1, 0.9, 1.05]);
  kit.sphere('accent', 0.78, [-1.38, 1.06, 0.14], [1, 0.92, 1.1]);
  kit.sphere('glow', 0.11, [-1.6, 1.1, 0.42]);
  kit.sphere('glow', 0.11, [-1.38, 1.04, 0.5]);
  kit.sphere('glow', 0.11, [-1.16, 1.1, 0.42]);
  // 右臂与护手
  kit.cone('body', 0.6, 0.68, 1.22, [1.38, 2.02, 0.1], [0.12, 0, -0.04], 12);
  kit.sphere('accent', 0.64, [1.38, 1.4, 0.24], [1, 0.9, 1.05]);
  kit.sphere('accent', 0.8, [1.38, 1.08, 0.3], [1, 0.92, 1.1]);
  // 巨型臂锤：长柄 + 圆角锤头 + 熔缝
  kit.cone('body', 0.16, 0.22, 2.0, [1.42, 0.62, 0.62], [Math.PI / 2 + 0.35, 0, 0], 10);
  kit.sphere('accent', 1.34, [1.42, 0.52, 1.02], [1.12, 0.74, 0.92]);
  kit.sphere('body', 1.0, [1.42, 0.52, 1.02], [1.22, 0.82, 0.98]);
  kit.sphere('glow', 0.98, [1.42, 0.52, 1.02], [1.4, 0.2, 1.08]); // 锤头赤热熔缝
  kit.sphere('accent', 0.5, [1.42, 0.52, 1.52], [0.86, 0.9, 0.4]); // 锤首
  kit.sphere('glow', 0.18, [1.42, 0.52, 1.7], [0.9, 0.9, 0.5]);
  // 背脊熔刺 ×5、胸甲熔纹 ×3、肩甲炉栅
  for (let i = 0; i < 5; i++) {
    const y = 1.7 + i * 0.42;
    kit.cone('accent', 0.0, 0.26, 0.7, [0, y, -0.9], [-0.9 - i * 0.1, 0, 0], 6);
    kit.cone('glow', 0.0, 0.1, 0.3, [0, y + 0.1, -1.16], [-0.9 - i * 0.1, 0, 0], 5);
  }
  kit.box('glow', [0.06, 0.9, 0.06], [0.55, 2.4, 0.66], [0, 0, 0.5]);
  kit.box('glow', [0.06, 0.7, 0.06], [-0.6, 2.2, 0.68], [0, 0, -0.4]);
  kit.box('glow', [0.06, 0.6, 0.06], [0.3, 1.9, 0.7], [0, 0, 0.9]);
  for (const s of [-1, 1]) {
    for (let i = 0; i < 3; i++) kit.box('glow', [0.5, 0.05, 0.08], [s * 1.36, 2.55 + i * 0.2, 0.5 - i * 0.08], [0.3, 0, 0]);
  }
  // 霜蓝封印锁链：斜跨胸背 ×3 + 左臂锁环 ×2 + 锤头符文（与地面封印同色：被囚的典狱长）
  kit.box('gem', [0.08, 1.5, 0.07], [0.1, 2.3, 0.84], [0, 0, 0.6]);
  kit.box('gem', [0.08, 1.3, 0.07], [-0.2, 2.2, 0.86], [0, 0, -0.5]);
  kit.box('gem', [0.08, 1.1, 0.07], [0.05, 2.3, -0.86], [0, 0, 0.3]);
  kit.torus('gem', 0.9, 0.07, [-1.38, 1.9, 0.06], [Math.PI / 2, 0, 0]);
  kit.torus('gem', 0.84, 0.06, [-1.38, 2.12, 0.08], [Math.PI / 2, 0.3, 0]);
  kit.box('gem', [0.5, 0.06, 0.08], [1.42, 1.02, 1.02]);
  kit.box('gem', [0.06, 0.3, 0.3], [2.16, 0.52, 1.02]);
}

const ENEMY_BUILDERS: Record<EnemyKind, (kit: PartKit) => void> = {
  stalker: buildStalker,
  cinder: buildCinder,
  warden: buildWarden,
  boss: buildBoss,
};

export interface EnemyVisual {
  readonly root: TransformNode;
  readonly kind: EnemyKind;
  readonly top: number;
  readonly hover: number;
  readonly meshes: Partial<Record<MatGroupKey, Mesh>>;
  readonly mats: Partial<Record<MatGroupKey, StandardMaterial>>;
  readonly base: Record<MatGroupKey, { diffuse: Color3; emissive: Color3 }>;
  setEnabled(v: boolean): void;
  dispose(): void;
}

interface Tint {
  diffuse: Color3;
  emissive: Color3;
  /** 金属感：高光颜色与锐度（灰烬盾卫 / 典狱长的甲片）。 */
  specular?: Color3;
  specularPower?: number;
}

const ENEMY_TINTS: Record<MatGroupKey, Tint> = {
  body: {
    diffuse: PALETTE.charcoal.scale(1.7),
    emissive: PALETTE.deepRed.scale(0.25),
    specular: new Color3(0.22, 0.2, 0.19),
    specularPower: 40,
  },
  accent: { diffuse: PALETTE.darkRed.scale(1.1), emissive: PALETTE.darkRed.scale(0.42) },
  glow: { diffuse: Color3.Black(), emissive: PALETTE.amber.clone() },
  gem: { diffuse: Color3.Black(), emissive: PALETTE.frost.scale(0.9) },
};

/** 每种敌人的材质差异：骨炭 / 焦布 / 灰钢 / 黑铁，让同屏敌人不用看血条也能区分。 */
const ENEMY_KIND_TINTS: Partial<Record<EnemyKind, Partial<Record<MatGroupKey, Tint>>>> = {
  stalker: {
    body: { diffuse: new Color3(0.16, 0.14, 0.13), emissive: PALETTE.deepRed.scale(0.3), specular: new Color3(0.1, 0.09, 0.08), specularPower: 14 },
    accent: { diffuse: new Color3(0.4, 0.33, 0.26), emissive: PALETTE.deepRed.scale(0.22) },
    glow: { diffuse: Color3.Black(), emissive: PALETTE.amberHot.clone() },
  },
  cinder: {
    body: { diffuse: new Color3(0.08, 0.07, 0.07), emissive: PALETTE.deepRed.scale(0.2) },
    accent: { diffuse: new Color3(0.38, 0.1, 0.08), emissive: PALETTE.darkRed.scale(0.55) },
    glow: { diffuse: Color3.Black(), emissive: PALETTE.amberHot.scale(1.1) },
  },
  warden: {
    body: { diffuse: new Color3(0.3, 0.3, 0.32), emissive: PALETTE.deepRed.scale(0.12), specular: new Color3(0.42, 0.44, 0.46), specularPower: 72 },
    accent: { diffuse: new Color3(0.36, 0.1, 0.1), emissive: PALETTE.darkRed.scale(0.35), specular: new Color3(0.2, 0.16, 0.16), specularPower: 48 },
    gem: { diffuse: Color3.Black(), emissive: PALETTE.frost.clone() },
  },
  boss: {
    body: { diffuse: new Color3(0.14, 0.13, 0.14), emissive: PALETTE.deepRed.scale(0.3), specular: new Color3(0.3, 0.28, 0.3), specularPower: 56 },
    accent: { diffuse: new Color3(0.42, 0.12, 0.1), emissive: PALETTE.darkRed.scale(0.45), specular: new Color3(0.22, 0.18, 0.18), specularPower: 40 },
    glow: { diffuse: Color3.Black(), emissive: PALETTE.amberHot.scale(1.15) },
    gem: { diffuse: Color3.Black(), emissive: PALETTE.frost.scale(1.1) },
  },
};

/** 按种类构建模板（惰性，每会话每种类一次），返回可克隆的合并网格组。 */
export class EnemyVisualFactory {
  private readonly templates = new Map<EnemyKind, Partial<Record<MatGroupKey, Mesh>>>();

  constructor(private readonly scene: Scene) {}

  private template(kind: EnemyKind): Partial<Record<MatGroupKey, Mesh>> {
    let tpl = this.templates.get(kind);
    if (!tpl) {
      const kit = new PartKit(this.scene);
      kit.scene; // 保留引用
      ENEMY_BUILDERS[kind as EnemyKind](kit);
      tpl = kit.buildMerged(`tpl-${kind}`);
      for (const g of GROUPS) {
        const m = tpl[g];
        if (m) {
          m.setEnabled(false);
          m.isPickable = false;
        }
      }
      this.templates.set(kind, tpl);
    }
    return tpl;
  }

  create(kind: EnemyKind, name: string): EnemyVisual {
    const tpl = this.template(kind);
    const root = new TransformNode(name, this.scene);
    const mats: Partial<Record<MatGroupKey, StandardMaterial>> = {};
    const base = {} as Record<MatGroupKey, { diffuse: Color3; emissive: Color3 }>;
    const meshes: Partial<Record<MatGroupKey, Mesh>> = {};
    for (const g of GROUPS) {
      const src = tpl[g];
      if (!src) continue;
      const tint = { ...ENEMY_TINTS[g], ...(ENEMY_KIND_TINTS[kind]?.[g] ?? {}) };
      const mat =
        g === 'glow' || g === 'gem'
          ? createGlowMaterial(this.scene, `${name}-${g}`, tint.emissive)
          : createLitMaterial(this.scene, `${name}-${g}`, tint.diffuse, tint.emissive, 1, tint.specular, tint.specularPower);
      mats[g] = mat;
      base[g] = { diffuse: tint.diffuse.clone(), emissive: tint.emissive.clone() };
      const clone = src.clone(`${name}-${g}`, root, true);
      if (clone) {
        clone.setEnabled(true);
        clone.material = mat;
        clone.isPickable = false;
        meshes[g] = clone;
      }
    }
    const visual: EnemyVisual = {
      root,
      kind,
      top: ENEMY_TOPS[kind],
      hover: ENEMY_HOVER[kind],
      meshes,
      mats,
      base,
      setEnabled(v: boolean): void {
        root.setEnabled(v);
      },
      dispose(): void {
        root.dispose(false, false);
        for (const g of GROUPS) {
          meshes[g]?.dispose();
          mats[g]?.dispose();
        }
      },
    };
    return visual;
  }

  dispose(): void {
    for (const tpl of this.templates.values()) {
      for (const g of GROUPS) tpl[g]?.dispose();
    }
    this.templates.clear();
  }
}

/* ------------------------------------------------------------------ */
/* 玩家武器（桌面第一人称 / VR 手柄）                                        */
/* ------------------------------------------------------------------ */

export interface WeaponVisuals {
  readonly swordRoot: TransformNode;
  readonly shieldRoot: TransformNode;
  readonly shieldOutlineMat: StandardMaterial;
  readonly shieldFillMat: StandardMaterial;
  readonly bladeMat: StandardMaterial;
  readonly gemMat: StandardMaterial;
  readonly accentMat: StandardMaterial;
  readonly bodyMat: StandardMaterial;
  readonly pommelMat: StandardMaterial;
  dispose(): void;
}

/** 构建剑（右手）与圆盾（左手）。根部原点即握持点；剑刃 / 盾面朝局部 +Z。 */
export function createWeaponVisuals(scene: Scene, namePrefix = 'weapon'): WeaponVisuals {
  const swordRoot = new TransformNode(`${namePrefix}-sword-root`, scene);
  const shieldRoot = new TransformNode(`${namePrefix}-shield-root`, scene);

  const bladeMat = createGlowMaterial(scene, `${namePrefix}-blade`, PALETTE.amber.clone(), 1);
  bladeMat.emissiveColor = PALETTE.amber.scale(0.95);
  const accentMat = createLitMaterial(scene, `${namePrefix}-accent`, PALETTE.darkRed, PALETTE.darkRed, 0.35);
  const bodyMat = createLitMaterial(scene, `${namePrefix}-body`, PALETTE.slate, PALETTE.deepRed, 0.2);
  const pommelMat = createGlowMaterial(scene, `${namePrefix}-pommel`, PALETTE.amberHot.clone(), 1);
  const shieldOutlineMat = createGlowMaterial(scene, `${namePrefix}-shield-o`, PALETTE.frost.clone(), 0.95);
  const shieldFillMat = createGlowMaterial(scene, `${namePrefix}-shield-f`, PALETTE.frost.clone(), 0.28, true);
  shieldFillMat.emissiveColor = PALETTE.frost.scale(0.55);
  const gemMat = createGlowMaterial(scene, `${namePrefix}-gem`, PALETTE.frost.clone(), 1);
  gemMat.emissiveColor = PALETTE.frost.scale(0.9);

  // --- 剑：分段金属剑脊 + 琥珀发光刃缘 / 菱形符文 + 霜蓝宝石护手 ---
  {
    const kit = new PartKit(scene);
    kit.scene;
    // 六面剑身：薄芯 + 中央厚脊 + 剑肩，受光时有清楚的金属折面
    kit.box('body', [0.05, 0.1, 0.9], [0, 0, 0.66]);
    kit.box('body', [0.078, 0.04, 0.86], [0, 0, 0.65]);
    kit.box('body', [0.096, 0.05, 0.09], [0, 0, 0.21]);
    kit.box('body', [0.07, 0.048, 0.14], [0, 0, 1.11]);
    kit.cone('body', 0.0, 0.098, 0.28, [0, 0, 1.27], [Math.PI / 2, 0, 0], 4);
    // 发光刃线与剑尖包边（仍覆盖判定所用的 z=0.24 → 1.45 区间）
    kit.box('glow', [0.02, 0.024, 0.93], [0, 0.062, 0.67]);
    kit.box('glow', [0.02, 0.024, 0.93], [0, -0.062, 0.67]);
    kit.box('glow', [0.081, 0.014, 0.7], [0, 0, 0.63]);
    kit.cone('glow', 0.0, 0.108, 0.28, [0, 0, 1.3], [Math.PI / 2, 0, 0], 4);
    // 三枚菱形余烬符文 + 靠近剑尖的短刻线（绕 X 旋转，双面可见）
    kit.box('glow', [0.083, 0.046, 0.046], [0, 0, 0.4], [Math.PI / 4, 0, 0]);
    kit.box('glow', [0.083, 0.062, 0.062], [0, 0, 0.59], [Math.PI / 4, 0, 0]);
    kit.box('glow', [0.083, 0.046, 0.046], [0, 0, 0.78], [Math.PI / 4, 0, 0]);
    kit.box('glow', [0.082, 0.015, 0.045], [0, 0, 0.93]);
    const merged = kit.buildMerged(`${namePrefix}-sword`);
    if (merged.body) {
      merged.body.material = bodyMat;
      merged.body.parent = swordRoot;
    }
    if (merged.glow) {
      merged.glow.material = bladeMat;
      merged.glow.parent = swordRoot;
    }
  }
  {
    const kit = new PartKit(scene);
    kit.scene;
    // 展开的暗红双翼护手 + 钢制内芯，圆护手外圈再加一道金红环
    kit.sphere('accent', 0.26, [0, 0, 0.16], [1, 1.22, 0.68]);
    kit.torus('accent', 0.34, 0.035, [0, 0, 0.165], [Math.PI / 2, 0, 0]);
    kit.cone('accent', 0.0, 0.12, 0.38, [0, 0.18, 0.17], [0.26, 0, 0], 8);
    kit.cone('accent', 0.0, 0.12, 0.38, [0, -0.18, 0.17], [-0.26, 0, 0], 8);
    kit.cone('accent', 0.0, 0.085, 0.32, [-0.18, 0, 0.16], [0, 0, Math.PI / 2 - 0.16], 8);
    kit.cone('accent', 0.0, 0.085, 0.32, [0.18, 0, 0.16], [0, 0, -Math.PI / 2 + 0.16], 8);
    kit.cone('body', 0.0, 0.055, 0.43, [0, 0.185, 0.16], [0.25, 0, 0], 6);
    kit.cone('body', 0.0, 0.055, 0.43, [0, -0.185, 0.16], [-0.25, 0, 0], 6);
    kit.cone('body', 0.0, 0.05, 0.33, [-0.175, 0, 0.15], [0, 0, Math.PI / 2 - 0.16], 6);
    kit.cone('body', 0.0, 0.05, 0.33, [0.175, 0, 0.15], [0, 0, -Math.PI / 2 + 0.16], 6);
    kit.box('body', [0.115, 0.21, 0.03], [0, 0, 0.215]);
    kit.torus('accent', 0.155, 0.032, [0, 0, 0.238], [Math.PI / 2, 0, 0]);
    const merged = kit.buildMerged(`${namePrefix}-sword-guard`);
    if (merged.body) {
      merged.body.material = bodyMat;
      merged.body.parent = swordRoot;
    }
    if (merged.accent) {
      merged.accent.material = accentMat;
      merged.accent.parent = swordRoot;
    }
  }
  {
    const kit = new PartKit(scene);
    kit.scene;
    // 护手宝石：中央一大两小，冷色与暖色剑刃形成对比
    kit.sphere('gem', 0.12, [0, 0, 0.255], [1, 1.25, 0.55]);
    kit.sphere('gem', 0.062, [0, 0.13, 0.195], [1, 1, 0.55]);
    kit.sphere('gem', 0.062, [0, -0.13, 0.195], [1, 1, 0.55]);
    const merged = kit.buildMerged(`${namePrefix}-sword-gem`);
    if (merged.gem) {
      merged.gem.material = gemMat;
      merged.gem.parent = swordRoot;
    }
  }
  {
    const kit = new PartKit(scene);
    kit.scene;
    kit.cone('body', 0.075, 0.092, 0.34, [0, 0, -0.04], [Math.PI / 2, 0, 0], 10); // 握柄
    // 握柄缠绕环（同用受光暗红材质）
    for (const z of [-0.17, -0.11, -0.05, 0.01, 0.07]) {
      kit.torus('accent', 0.112, 0.022, [0, 0, z], [Math.PI / 2, 0, 0]);
    }
    kit.torus('body', 0.135, 0.03, [0, 0, 0.112], [Math.PI / 2, 0, 0]); // 护手下的钢制柄托
    const merged = kit.buildMerged(`${namePrefix}-sword-grip`);
    if (merged.body) {
      merged.body.material = bodyMat;
      merged.body.parent = swordRoot;
    }
    if (merged.accent) {
      merged.accent.material = accentMat;
      merged.accent.parent = swordRoot;
    }
  }
  {
    const kit = new PartKit(scene);
    kit.scene;
    kit.sphere('glow', 0.132, [0, 0, -0.245], [1, 1, 1.02]);
    kit.torus('glow', 0.126, 0.022, [0, 0, -0.205], [Math.PI / 2, 0, 0]);
    kit.torus('glow', 0.086, 0.018, [0, 0, -0.302], [Math.PI / 2, 0, 0]);
    kit.cone('glow', 0.0, 0.06, 0.12, [0, 0, -0.355], [-Math.PI / 2, 0, 0], 6);
    const merged = kit.buildMerged(`${namePrefix}-sword-pommel`);
    if (merged.glow) {
      merged.glow.material = pommelMat;
      merged.glow.parent = swordRoot;
    }
  }

  // --- 盾：暗红金属盾胎 + 钢制包边与加强筋 + 霜蓝双符环 / 宝石，盾面朝 +Z ---
  {
    const kit = new PartKit(scene);
    kit.scene;
    // 略扁的椭圆金属盾背（正面向 +Z 凸起）
    kit.sphere('accent', 0.94, [0, 0, 0], [1, 1, 0.13]);
    kit.torus('accent', 0.58, 0.035, [0, 0, 0.058], [Math.PI / 2, 0, 0]);
    const merged = kit.buildMerged(`${namePrefix}-shield-back`);
    if (merged.accent) {
      merged.accent.material = accentMat;
      merged.accent.parent = shieldRoot;
    }
  }
  {
    const kit = new PartKit(scene);
    kit.scene;
    // 钢制包边、中央盾凸和四根对角加强筋
    kit.torus('body', 0.94, 0.062, [0, 0, 0.022], [Math.PI / 2, 0, 0]);
    kit.sphere('body', 0.24, [0, 0, 0.055], [1, 1, 0.58]);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      kit.box('body', [0.2, 0.05, 0.036], [Math.cos(a) * 0.335, Math.sin(a) * 0.335, 0.052], [0, 0, a]);
    }
    // 四枚铆钉压在包边上
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2;
      kit.sphere('body', 0.1, [Math.cos(a) * 0.458, Math.sin(a) * 0.458, 0.04], [1, 1, 0.55]);
    }
    const merged = kit.buildMerged(`${namePrefix}-shield-steel`);
    if (merged.body) {
      merged.body.material = bodyMat;
      merged.body.parent = shieldRoot;
    }
  }
  {
    const kit = new PartKit(scene);
    kit.scene;
    // 霜蓝双符环 + 外环刻度 + 四枚菱形符文
    kit.torus('glow', 0.82, 0.026, [0, 0, 0.071], [Math.PI / 2, 0, 0]);
    kit.torus('glow', 0.5, 0.022, [0, 0, 0.076], [Math.PI / 2, 0, 0]);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      kit.box('glow', [0.028, 0.011, 0.018], [Math.cos(a) * 0.41, Math.sin(a) * 0.41, 0.066], [0, 0, a]);
    }
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2;
      kit.box('glow', [0.072, 0.072, 0.024], [Math.cos(a) * 0.33, Math.sin(a) * 0.33, 0.073], [0, 0, Math.PI / 4]);
    }
    const merged = kit.buildMerged(`${namePrefix}-shield-ring`);
    if (merged.glow) {
      merged.glow.material = shieldOutlineMat;
      merged.glow.parent = shieldRoot;
    }
  }
  {
    const kit = new PartKit(scene);
    kit.scene;
    // 宝石：中央大霜晶 + 四枚小晶
    kit.sphere('gem', 0.16, [0, 0, 0.09], [1, 1, 0.48]);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      kit.sphere('gem', 0.052, [Math.cos(a) * 0.205, Math.sin(a) * 0.205, 0.072], [1, 1, 0.45]);
    }
    const merged = kit.buildMerged(`${namePrefix}-shield-gem`);
    if (merged.gem) {
      merged.gem.material = gemMat;
      merged.gem.parent = shieldRoot;
    }
  }
  {
    const kit = new PartKit(scene);
    kit.scene;
    const disc = MeshBuilder.CreateDisc(
      'p',
      { radius: 0.445, tessellation: 24, sideOrientation: Mesh.DOUBLESIDE },
      scene,
    );
    // 保持默认 XY 朝向（法线 ±Z）。旧版绕 X 旋转 90° 后，半透明内盘实际是平躺在盾里的。
    kit.add('glow', disc, [0, 0, 0.035]);
    const merged = kit.buildMerged(`${namePrefix}-shield-disc`);
    if (merged.glow) {
      merged.glow.material = shieldFillMat;
      merged.glow.parent = shieldRoot;
    }
  }

  return {
    swordRoot,
    shieldRoot,
    shieldOutlineMat,
    shieldFillMat,
    bladeMat,
    gemMat,
    accentMat,
    bodyMat,
    pommelMat,
    dispose(): void {
      swordRoot.dispose(false, false);
      shieldRoot.dispose(false, false);
      for (const child of swordRoot.getChildMeshes(false)) child.dispose();
      for (const child of shieldRoot.getChildMeshes(false)) child.dispose();
      bladeMat.dispose();
      accentMat.dispose();
      bodyMat.dispose();
      pommelMat.dispose();
      shieldOutlineMat.dispose();
      shieldFillMat.dispose();
      gemMat.dispose();
    },
  };
}

/* ------------------------------------------------------------------ */
/* 弹丸 / 预警 / 特效 / 余烬 池的基础几何                                    */
/* ------------------------------------------------------------------ */

/** 生成单个弹丸网格（球核 + 环），材质由调用方每次设置或复用。 */
export function createProjectileMesh(scene: Scene, name: string, material: StandardMaterial): Mesh {
  const core = MeshBuilder.CreateSphere(`${name}-core`, { diameter: 0.3, segments: 8 }, scene);
  const ring = MeshBuilder.CreateTorus(`${name}-ring`, { diameter: 0.56, thickness: 0.05, tessellation: 16 }, scene);
  ring.rotation.x = Math.PI / 2;
  const ring2 = MeshBuilder.CreateTorus(`${name}-ring2`, { diameter: 0.44, thickness: 0.035, tessellation: 16 }, scene);
  ring2.rotation.z = Math.PI / 4;
  const merged = Mesh.MergeMeshes([core, ring, ring2], true, true);
  const mesh = merged ?? core;
  mesh.name = name;
  mesh.material = material;
  mesh.isPickable = false;
  return mesh;
}

/** 一个圆环网格（水平放在 y=0 平面，XZ 平面内）。 */
export function createRingMesh(scene: Scene, name: string, material: StandardMaterial): Mesh {
  const mesh = MeshBuilder.CreateTorus(name, { diameter: 2, thickness: 0.055, tessellation: 28 }, scene);
  mesh.material = material;
  mesh.isPickable = false;
  return mesh;
}

/** 一个薄圆盘网格（水平放在 y=0 平面）。 */
export function createDiscMesh(scene: Scene, name: string, material: StandardMaterial): Mesh {
  const disc = MeshBuilder.CreateDisc(name, { radius: 1, tessellation: 28 }, scene);
  disc.rotation.x = Math.PI / 2;
  disc.material = material;
  disc.isPickable = false;
  return disc;
}

/** 地面落点标记（VR 传送）：环 + 内点。 */
export function createMarkerMesh(scene: Scene, material: StandardMaterial): Mesh {
  const ring = MeshBuilder.CreateTorus('marker-ring', { diameter: 0.8, thickness: 0.06, tessellation: 24 }, scene);
  const dot = MeshBuilder.CreateSphere('marker-dot', { diameter: 0.16, segments: 6 }, scene);
  dot.position.set(0, 0.06, 0);
  const merged = Mesh.MergeMeshes([ring, dot], true, true);
  const mesh = merged ?? ring;
  mesh.name = 'vr-teleport-marker';
  mesh.material = material;
  mesh.isPickable = false;
  mesh.setEnabled(false);
  return mesh;
}

/* ------------------------------------------------------------------ */
/* 环境余烬粒子（手动薄实例，≤80）                                           */
/* ------------------------------------------------------------------ */

export interface EmberField {
  readonly mesh: Mesh;
  update(dt: number, time: number, bounds: number): void;
  reset(): void;
  dispose(): void;
}

/** 在 ±bounds 的方形场地内缓慢上升的余烬；单个网格 + thin instances（1 个 draw call）。 */
export function createEmberField(scene: Scene, count = 56): EmberField {
  const mat = createGlowMaterial(scene, 'ember-glow', PALETTE.amber.scale(0.9), 0.85);
  const mesh = MeshBuilder.CreateBox('ambient-embers', { width: 0.05, height: 0.05, depth: 0.05 }, scene);
  mesh.material = mat;
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.doNotSyncBoundingInfo = true;

  const data = new Float32Array(count * 16);
  const px = new Float32Array(count);
  const py = new Float32Array(count);
  const pz = new Float32Array(count);
  const vy = new Float32Array(count);
  const drift = new Float32Array(count);
  const phase = new Float32Array(count);
  const size = new Float32Array(count);
  const BOUNDS = 9;

  const seed = (i: number): void => {
    px[i] = (Math.random() * 2 - 1) * BOUNDS;
    pz[i] = (Math.random() * 2 - 1) * BOUNDS;
    py[i] = Math.random() * 3.8 + 0.05;
    vy[i] = 0.18 + Math.random() * 0.42;
    drift[i] = (Math.random() * 2 - 1) * 0.22;
    phase[i] = Math.random() * Math.PI * 2;
    size[i] = 0.55 + Math.random() * 1.1;
  };
  for (let i = 0; i < count; i++) {
    seed(i);
    data[i * 16 + 15] = 1;
  }

  let lastBounds = BOUNDS;
  const writeMatrix = (i: number, x: number, y: number, z: number, s: number): void => {
    const o = i * 16;
    data[o] = s;
    data[o + 5] = s;
    data[o + 10] = s;
    data[o + 12] = x;
    data[o + 13] = y;
    data[o + 14] = z;
  };
  const writeAll = (time: number): void => {
    for (let i = 0; i < count; i++) {
      const x = px[i] + Math.sin(time * 0.6 + phase[i]) * 0.35;
      const z = pz[i] + Math.cos(time * 0.45 + phase[i]) * 0.35;
      writeMatrix(i, x, py[i], z, size[i]);
    }
    mesh.thinInstanceSetBuffer('matrix', data, 16, false);
  };
  writeAll(0);

  return {
    mesh,
    update(dt: number, time: number, bounds: number): void {
      if (bounds !== lastBounds) lastBounds = bounds;
      const lim = Math.min(bounds - 0.2, BOUNDS);
      for (let i = 0; i < count; i++) {
        py[i] += (vy[i] + Math.sin(time * 1.7 + phase[i]) * 0.12) * dt;
        px[i] += drift[i] * dt;
        if (px[i] > lim) px[i] = -lim;
        if (px[i] < -lim) px[i] = lim;
        if (py[i] > 4.2) {
          py[i] = 0.06;
          px[i] = (Math.random() * 2 - 1) * lim;
          pz[i] = (Math.random() * 2 - 1) * lim;
        }
      }
      writeAll(time);
    },
    reset(): void {
      for (let i = 0; i < count; i++) seed(i);
      writeAll(0);
    },
    dispose(): void {
      mesh.dispose();
      mat.dispose();
    },
  };
}

/** 向量工具（供场景层复用，避免每帧 new Vector3）。 */
export const TMP = {
  v1: new Vector3(),
  v2: new Vector3(),
  v3: new Vector3(),
};
