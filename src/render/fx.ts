/**
 * 池化特效基础件：地面圆环 / 圆盘 / 发光剑气条（预警、爆炸、新星、X 型剑气等）
 * 与 DOM 浮字层（伤害数字 / 回复量，按引擎 effects 的 text 字段投影到屏幕）。
 * 所有对象在构造时一次性创建，运行期只改属性 / 开关，不每帧创建或销毁。
 */
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import type { Scene } from '@babylonjs/core/scene';
import type { EffectState } from '../core/types';

const MAX_RINGS = 56;
const MAX_DISCS = 24;
const MAX_WALLS = 16;
const MAX_STREAKS = 72;

interface PoolSlot {
  mesh: Mesh;
  mat: StandardMaterial;
}

class DiscPool {
  private readonly slots: PoolSlot[] = [];
  private count = 0;
  private readonly color = new Color3();

  constructor(
    private readonly scene: Scene,
    name: string,
    capacity: number,
    private readonly kind: 'ring' | 'disc' | 'wall',
  ) {
    for (let i = 0; i < capacity; i++) {
      const mat = new StandardMaterial(`${name}-mat-${i}`, scene);
      mat.diffuseColor = Color3.Black();
      mat.specularColor = Color3.Black();
      mat.disableLighting = true;
      mat.emissiveColor = Color3.Black();
      mat.alpha = 0;
      mat.backFaceCulling = false;
    if (kind === 'disc' || kind === 'wall') mat.disableDepthWrite = true;
      const mesh = buildUnitMesh(scene, `${name}-${i}`, kind, mat);
      mesh.setEnabled(false);
      mesh.isPickable = false;
      this.slots.push({ mesh, mat });
    }
  }

  begin(): void {
    this.count = 0;
  }

  add(x: number, z: number, radius: number, color: Color3, alpha: number, y = 0.07, yaw = 0): void {
    if (this.count >= this.slots.length || radius <= 0 || alpha <= 0) return;
    const slot = this.slots[this.count] as PoolSlot;
    this.count++;
    slot.mesh.position.set(x, y, z);
    if (this.kind === 'ring') slot.mesh.scaling.set(radius, 1, radius);
    else if (this.kind === 'wall') {
      slot.mesh.scaling.set(radius, radius, 1);
      // 环面已在 buildUnitMesh 中立起（绕 X 轴 90°），再绕 Y 轴转向观察者
      slot.mesh.rotation.set(Math.PI / 2, yaw, 0);
    }
    else slot.mesh.scaling.set(radius, radius, radius);
    this.color.copyFrom(color);
    slot.mat.emissiveColor.copyFrom(this.color);
    slot.mat.alpha = alpha > 1 ? 1 : alpha;
    slot.mesh.setEnabled(true);
  }

  end(): void {
    for (let i = this.count; i < this.slots.length; i++) {
      const slot = this.slots[i] as PoolSlot;
      if (slot.mesh.isEnabled()) slot.mesh.setEnabled(false);
    }
  }

  dispose(): void {
    for (const slot of this.slots) {
      slot.mesh.dispose();
      slot.mat.dispose();
    }
  }
}

function buildUnitMesh(scene: Scene, name: string, kind: 'ring' | 'disc' | 'wall', material: StandardMaterial): Mesh {
  if (kind === 'ring') {
    // 单位圆环：直径 2、半径 1（scaling.x/z = radius）
    return createTorus(scene, name, material);
  }
  if (kind === 'wall') {
    // 竖立的冲击环：几何默认躺在 XZ 平面，绕 X 轴立起；朝向由 add() 的 yaw 决定
    const m = createTorus(scene, name, material);
    m.rotation.x = Math.PI / 2;
    return m;
  }
  return createDisc(scene, name, material);
}

function createTorus(scene: Scene, name: string, material: StandardMaterial): Mesh {
  const m = MeshBuilder.CreateTorus(name, { diameter: 2, thickness: 0.06, tessellation: 30 }, scene);
  m.material = material;
  return m;
}

function createDisc(scene: Scene, name: string, material: StandardMaterial): Mesh {
  const m = MeshBuilder.CreateDisc(name, { radius: 1, tessellation: 26 }, scene);
  m.rotation.x = Math.PI / 2;
  m.material = material;
  return m;
}

/**
 * 发光剑气条池：局部 +Z 为长轴，rotation.y = atan2(dx, dz) 对齐方向；
 * tilt 让条带抬头 / 低头（负值尖端朝上，用作竖向火柱），roll 绕长轴翻转。
 */
class StreakPool {
  private readonly slots: PoolSlot[] = [];
  private count = 0;
  private readonly color = new Color3();

  constructor(private readonly scene: Scene, name: string, capacity: number) {
    for (let i = 0; i < capacity; i++) {
      const mat = new StandardMaterial(`${name}-mat-${i}`, scene);
      mat.diffuseColor = Color3.Black();
      mat.specularColor = Color3.Black();
      mat.disableLighting = true;
      mat.emissiveColor = Color3.Black();
      mat.alpha = 0;
      mat.backFaceCulling = false;
      mat.disableDepthWrite = true;
      const mesh = MeshBuilder.CreateBox(`${name}-${i}`, { width: 0.16, height: 0.03, depth: 1 }, scene);
      mesh.material = mat;
      mesh.setEnabled(false);
      mesh.isPickable = false;
      this.slots.push({ mesh, mat });
    }
  }

  begin(): void {
    this.count = 0;
  }

  add(
    x: number,
    z: number,
    angle: number,
    length: number,
    width: number,
    color: Color3,
    alpha: number,
    y = 0.85,
    tilt = 0,
    roll = 0,
  ): void {
    if (this.count >= this.slots.length || length <= 0 || alpha <= 0) return;
    const slot = this.slots[this.count] as PoolSlot;
    this.count++;
    slot.mesh.position.set(x, y, z);
    slot.mesh.rotation.set(tilt, angle, roll);
    slot.mesh.scaling.set(width, 1, length);
    this.color.copyFrom(color);
    slot.mat.emissiveColor.copyFrom(this.color);
    slot.mat.alpha = alpha > 1 ? 1 : alpha;
    slot.mesh.setEnabled(true);
  }

  end(): void {
    for (let i = this.count; i < this.slots.length; i++) {
      const slot = this.slots[i] as PoolSlot;
      if (slot.mesh.isEnabled()) slot.mesh.setEnabled(false);
    }
  }

  dispose(): void {
    for (const slot of this.slots) {
      slot.mesh.dispose();
      slot.mat.dispose();
    }
  }
}

/** 地面圆环 + 半透明圆盘 + 空中发光剑气条池：begin → add* → end 驱动一帧。 */
export class GroundFxPool {
  private readonly rings: DiscPool;
  private readonly discs: DiscPool;
  private readonly walls: DiscPool;
  private readonly streaks: StreakPool;

  constructor(scene: Scene) {
    this.rings = new DiscPool(scene, 'fx-ring', MAX_RINGS, 'ring');
    this.discs = new DiscPool(scene, 'fx-disc', MAX_DISCS, 'disc');
    this.walls = new DiscPool(scene, 'fx-wall', MAX_WALLS, 'wall');
    this.streaks = new StreakPool(scene, 'fx-streak', MAX_STREAKS);
  }

  begin(): void {
    this.rings.begin();
    this.discs.begin();
    this.walls.begin();
    this.streaks.begin();
  }

  ring(x: number, z: number, radius: number, color: Color3, alpha: number, y = 0.07): void {
    this.rings.add(x, z, radius, color, alpha, y);
  }

  disc(x: number, z: number, radius: number, color: Color3, alpha: number, y = 0.05): void {
    this.discs.add(x, z, radius, color, alpha, y);
  }

  /** 竖立冲击环（弹反 / 弹刀 / 终结技的「气浪」）；yaw 为环面朝向（atan2(dx, dz) 指向观察者）。 */
  wall(x: number, z: number, radius: number, color: Color3, alpha: number, y = 1.1, yaw = 0): void {
    this.walls.add(x, z, radius, color, alpha, y, yaw);
  }

  streak(
    x: number,
    z: number,
    angle: number,
    length: number,
    width: number,
    color: Color3,
    alpha: number,
    y = 0.85,
    tilt = 0,
    roll = 0,
  ): void {
    this.streaks.add(x, z, angle, length, width, color, alpha, y, tilt, roll);
  }

  /**
   * 径向爆散：以 (x,z) 为中心向外发散 n 条火星 / 火柱。
   * tilt<0 时条带尖端朝上（像从地面窜起的火舌），tilt=0 为平铺的放射火星。
   */
  burst(
    x: number,
    z: number,
    count: number,
    inner: number,
    length: number,
    width: number,
    color: Color3,
    alpha: number,
    y = 0.6,
    tilt = 0,
    phase = 0,
  ): void {
    for (let i = 0; i < count; i++) {
      const a = phase + (i / count) * Math.PI * 2;
      const dx = Math.sin(a);
      const dz = Math.cos(a);
      const len = length * (0.75 + 0.25 * ((i * 7) % 5) / 4);
      const mid = inner + len * 0.5;
      this.streaks.add(x + dx * mid, z + dz * mid, a, len, width, color, alpha, y, tilt, 0);
    }
  }

  end(): void {
    this.rings.end();
    this.discs.end();
    this.walls.end();
    this.streaks.end();
  }

  dispose(): void {
    this.rings.dispose();
    this.discs.dispose();
    this.walls.dispose();
    this.streaks.dispose();
  }
}

/** 预警环：给定剩余时间与总时长，衰减节奏由调用方决定；此处仅做 alpha 计算。 */
export function telegraphPulse(remaining: number, duration: number, time: number): number {
  const total = duration > 1e-6 ? duration : 0.001;
  const progress = 1 - Math.min(1, Math.max(0, remaining / total));
  return 0.32 + 0.28 * progress + 0.1 * Math.sin(time * 18);
}

/* ------------------------------------------------------------------ */
/* DOM 浮字层                                                           */
/* ------------------------------------------------------------------ */

interface FloatSlot {
  el: HTMLDivElement;
  used: boolean;
}

export type Projector = (x: number, y: number, z: number, out: ScreenPoint) => boolean;

export interface ScreenPoint {
  x: number;
  y: number;
}

export class FloatingTextLayer {
  private readonly layer: HTMLDivElement;
  private readonly slots: Map<number, FloatSlot> = new Map();
  private readonly activeIds = new Set<number>();
  private readonly point: ScreenPoint = { x: 0, y: 0 };

  constructor(parent: HTMLElement, id = 'float-layer') {
    this.layer = document.createElement('div');
    this.layer.id = id;
    this.layer.className = 'float-layer';
    this.layer.setAttribute('aria-hidden', 'true');
    parent.appendChild(this.layer);
  }

  /** 引擎特效中带 text 的条目（hit / crit / burn / heal）投影到屏幕。 */
  sync(
    effects: readonly EffectState[],
    project: Projector,
    cameraX: number,
    cameraZ: number,
  ): void {
    this.activeIds.clear();
    for (let i = 0; i < effects.length; i++) {
      const fx = effects[i] as EffectState;
      const text = fx.text;
      if (!text) continue;
      this.activeIds.add(fx.id);
      let slot = this.slots.get(fx.id);
      if (!slot) {
        const el = document.createElement('div');
        el.className = 'float-text';
        this.layer.appendChild(el);
        slot = { el, used: true };
        this.slots.set(fx.id, slot);
      }
      slot.used = true;
      const progress = fx.maxTtl > 0 ? 1 - fx.ttl / fx.maxTtl : 1;
      // 轻微朝向相机偏移（朝相机方向偏 0.25m），避免埋在敌人内部
      const dx = fx.x - cameraX;
      const dz = fx.z - cameraZ;
      const len = Math.hypot(dx, dz) || 1;
      const wx = fx.x + (dx / len) * 0.25;
      const wz = fx.z + (dz / len) * 0.25;
      const wy = 1.7 + progress * 0.9 + (fx.kind === 'crit' ? 0.25 : 0);
      const visible = project(wx, wy, wz, this.point);
      const el = slot.el;
      if (!visible) {
        el.style.opacity = '0';
        continue;
      }
      el.textContent = text;
      el.dataset.kind = fx.kind;
      const cls =
        fx.kind === 'heal' || fx.kind === 'burn'
          ? 'float-text float-heal'
          : fx.kind === 'crit'
            ? 'float-text float-crit'
            : 'float-text float-hit';
      if (el.className !== cls) el.className = cls;
      const scale = fx.kind === 'crit' ? 1 + 0.35 * (1 - progress) : 1 - 0.15 * progress;
      el.style.transform = `translate(-50%, -50%) translate(${this.point.x.toFixed(1)}px, ${this.point.y.toFixed(
        1,
      )}px) scale(${scale.toFixed(3)})`;
      el.style.opacity = Math.min(1, Math.max(0, fx.ttl / fx.maxTtl) * 1.6).toFixed(2);
    }
    // 回收消失的特效元素（避免 Map 无限增长）
    if (this.slots.size > this.activeIds.size + 12) {
      for (const [id, slot] of this.slots) {
        if (!this.activeIds.has(id)) {
          slot.el.remove();
          this.slots.delete(id);
        }
      }
    }
  }

  /** 供测试或房间切换时手动清空。 */
  clear(): void {
    for (const slot of this.slots.values()) slot.el.remove();
    this.slots.clear();
    this.activeIds.clear();
  }

  dispose(): void {
    this.clear();
    this.layer.remove();
  }
}
