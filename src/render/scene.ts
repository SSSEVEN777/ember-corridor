/**
 * 场景舞台：相机 rig、灯光/雾、竞技场（按房间重建）、敌人视觉与受击/冻结/灼烧反馈、
 * 世界空间血条、弹丸池、预警与事件特效、第一人称剑盾动画、余烬粒子。
 * 只读取 RunEngine 的 state；不直接改核心数据。
 */
import { Scene } from '@babylonjs/core/scene';
import { FreeCamera } from '@babylonjs/core/Cameras/freeCamera';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { PointLight } from '@babylonjs/core/Lights/pointLight';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { TrailMesh } from '@babylonjs/core/Meshes/trailMesh';
import { CreatePlane } from '@babylonjs/core/Meshes/Builders/planeBuilder';
import { DefaultRenderingPipeline } from '@babylonjs/core/PostProcesses/RenderPipeline/Pipelines/defaultRenderingPipeline';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import type { Engine } from '@babylonjs/core/Engines/engine';
import type { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import type {
  BladeContact,
  EffectState,
  EnemyKind,
  EnemyState,
  GameEvent,
  Obstacle,
  ProjectileState,
  RunState,
  SwordQiWaveState,
} from '../core/types';
import { ARENA, BOSS_DEF, ENEMY_DEFS, ROOM_TEMPLATES } from '../data/content';
import { PALETTE, createGlowMaterial } from './materials';
import {
  type ArenaBuild,
  type EmberField,
  type EnemyVisual,
  EnemyVisualFactory,
  type WeaponVisuals,
  buildArena,
  createEmberField,
  createProjectileMesh,
  createWeaponVisuals,
} from './models';
import { GroundFxPool, FloatingTextLayer, telegraphPulse } from './fx';
import { enemyBarScale, enemyBarY } from './feedback';

const MAX_PROJECTILES = 60;
const BAR_WIDTH = 0.86;
const BAR_HEIGHT = 0.09;
const GROUPS = ['body', 'accent', 'glow'] as const;
type GroupKey = (typeof GROUPS)[number];

const DEFAULT_PITCH = 0;
export const DESKTOP_EYE_HEIGHT = 1.6;
export const PITCH_LIMIT = 1.1;

/** 敌人脚下存在感光环半径（米），略大于碰撞半径。 */
const PRESENCE_RADIUS: Record<EnemyKind, number> = {
  stalker: 0.82,
  cinder: 0.95,
  warden: 1.1,
  boss: 2.0,
};

interface EnemySlot {
  visual: EnemyVisual;
  barBg: Mesh | null;
  barFill: Mesh | null;
  barFillMat: StandardMaterial | null;
  seen: boolean;
  lastHp: number;
  hitFlash: number;
  spawnT: number;
  dieT: number;
  x: number;
  z: number;
  burnSparkAcc: number;
}

interface ProjectileSlot {
  mesh: Mesh;
  seen: boolean;
}

/** 把颜色 b 按权重 t 混入 a（就地写入 out，零分配）。 */
function mixRGB(out: Color3, a: Color3, b: Color3, t: number): void {
  const k = t < 0 ? 0 : t > 1 ? 1 : t;
  out.r = a.r + (b.r - a.r) * k;
  out.g = a.g + (b.g - a.g) * k;
  out.b = a.b + (b.b - a.b) * k;
}

function easeOut(t: number): number {
  const k = t < 0 ? 0 : t > 1 ? 1 : t;
  return 1 - (1 - k) * (1 - k);
}

export class Stage {
  readonly scene: Scene;
  readonly rig: TransformNode;
  readonly camera: FreeCamera;
  readonly floats: FloatingTextLayer;

  private readonly engine: Engine;
  private readonly canvas: HTMLCanvasElement;
  private readonly hemi: HemisphericLight;
  private readonly furnace: PointLight;
  private readonly rim: PointLight;
  private readonly fill: PointLight;
  private pipeline: DefaultRenderingPipeline | null = null;
  private readonly embers: EmberField;
  private readonly factory: EnemyVisualFactory;
  private readonly fx: GroundFxPool;
  private readonly weapons: WeaponVisuals;

  private arena: ArenaBuild | null = null;
  private arenaKey = '';

  private readonly enemySlots = new Map<number, EnemySlot>();
  private readonly projectileSlots = new Map<number, ProjectileSlot>();
  private readonly projectileFree: Mesh[] = [];
  private projectileCreated = 0;

  private readonly barBgMat: StandardMaterial;
  private readonly projAmberMat: StandardMaterial;
  private readonly projRingMat: StandardMaterial;
  private readonly frostMat: StandardMaterial;
  private readonly amberMat: StandardMaterial;
  private readonly swordTrail: TrailMesh;
  private readonly swordTrailTip: TransformNode;
  private readonly swordTrailMat: StandardMaterial;

  private readonly tmpA = new Color3();
  private readonly tmpB = new Color3();
  private readonly tmpP = new Vector3();
  private readonly tmpScreen = new Vector3();
  private readonly clearColor = new Color4(0.035, 0.028, 0.03, 1);

  private xrMode = false;
  private pitch = DEFAULT_PITCH;
  private px = 0;
  private pz = 0;
  private pyaw = Math.PI;

  // 武器动画计时
  private swingT = 0;
  private swingDir = 1;
  /** 挥速加伤带来的刀光增益 0..1（attack.speedFactor 1.0..1.8 映射）。 */
  private speedGlow = 0;
  private blockAmt = 0;
  private dashT = 0;
  private hurtT = 0;
  private parryT = 0;
  private healT = 0;
  private skillT = 0;
  private swordQiT = 0;
  private flashT = 0;
  private hitT = 0;
  private critT = 0;
  private trailFresh = false;

  constructor(scene: Scene, engine: Engine, canvas: HTMLCanvasElement, floatParent: HTMLElement) {
    this.scene = scene;
    this.engine = engine;
    this.canvas = canvas;

    // 光照：半球环境光 + 熔炉点光（无实时阴影/后处理/GlowLayer）
    this.hemi = new HemisphericLight('hemi-light', new Vector3(0.1, 1, 0.15), scene);
    this.hemi.intensity = 0.9;
    this.furnace = new PointLight('furnace-light', new Vector3(0, 3.2, -6.5), scene);
    this.furnace.intensity = 1.2;
    this.furnace.range = 30;
    // 冷色轮廓光（从入口侧打亮敌人/墙面剪影）+ 近身暖色补光（照亮武器与角色周边）
    this.rim = new PointLight('rim-light', new Vector3(0, 5.4, 5.6), scene);
    this.rim.diffuse = new Color3(0.3, 0.44, 0.72);
    this.rim.specular = new Color3(0.34, 0.48, 0.75);
    this.rim.intensity = 0.85;
    this.rim.range = 34;
    this.fill = new PointLight('fill-light', new Vector3(0.6, 2.4, 5.2), scene);
    this.fill.diffuse = new Color3(1.0, 0.68, 0.46);
    this.fill.specular = new Color3(1.0, 0.7, 0.5);
    this.fill.intensity = 0.5;
    this.fill.range = 20;

    // 相机 rig：rig 负责 x/z 与 yaw，子相机负责本地眼高与 pitch
    this.rig = new TransformNode('player-rig', scene);
    this.rig.position.set(0, 0, 6);
    this.rig.rotation.y = Math.PI;
    this.camera = new FreeCamera('player-camera', new Vector3(0, DESKTOP_EYE_HEIGHT, 0), scene);
    this.camera.parent = this.rig;
    this.camera.minZ = 0.08;
    this.camera.maxZ = 120;
    this.camera.fov = 1.02;
    this.camera.rotation.set(0, 0, 0);
    // 不调用 attachControl：输入由 main.ts 统一采集
    scene.activeCamera = this.camera;

    scene.fogMode = Scene.FOGMODE_EXP2;
    scene.clearColor = this.clearColor;
    scene.ambientColor = new Color3(0.12, 0.1, 0.1);

    // 共享材质
    this.barBgMat = createGlowMaterial(scene, 'hp-bar-bg', Color3.FromHexString('#3A1A1C'), 0.82, true);
    this.projAmberMat = createGlowMaterial(scene, 'proj-amber', PALETTE.amberHot.clone(), 0.95);
    this.projRingMat = createGlowMaterial(scene, 'proj-ring', Color3.FromHexString('#FF7A2A'), 1);
    this.frostMat = createGlowMaterial(scene, 'fx-frost', PALETTE.frost.clone(), 1);
    this.amberMat = createGlowMaterial(scene, 'fx-amber', PALETTE.amber.clone(), 1);

    this.fx = new GroundFxPool(scene);
    this.floats = new FloatingTextLayer(floatParent);
    this.factory = new EnemyVisualFactory(scene);
    this.embers = createEmberField(scene, 56);
    this.weapons = createWeaponVisuals(scene, 'desktop');
    this.attachDesktopWeapons();
    this.weapons.swordRoot.setEnabled(false);
    this.weapons.shieldRoot.setEnabled(false);
    // 单网格动态剑刃残影：跟随剑尖，不挂任何后处理，桌面与 WebXR 共用。
    this.swordTrailMat = createGlowMaterial(scene, 'sword-trail', PALETTE.amberHot.clone(), 0.8, true);
    this.swordTrailTip = new TransformNode('sword-trail-tip', scene);
    this.swordTrailTip.parent = this.weapons.swordRoot;
    this.swordTrailTip.position.set(0, 0, 1.22);
    this.swordTrail = new TrailMesh('sword-trail-mesh', this.swordTrailTip, scene, {
      diameter: 0.115,
      length: 16,
      segments: 16,
      sections: 4,
      doNotTaper: false,
      autoStart: false,
    });
    this.swordTrail.material = this.swordTrailMat;
    this.swordTrail.isPickable = false;
    this.swordTrail.alwaysSelectAsActiveMesh = true;
    this.swordTrail.setEnabled(false);

    // 大厅初始竞技场（空场展示）
    this.setRoom(0, ROOM_TEMPLATES[0]?.pillars ?? []);
    this.createPipeline();
  }

  /* ---------------------------------------------------------------- */
  /* 房间 / 主题                                                        */
  /* ---------------------------------------------------------------- */

  setRoom(roomIndex: number, obstacles: readonly Obstacle[]): void {
    let key = `${roomIndex}|`;
    for (const o of obstacles) key += `${o.x.toFixed(1)},${o.z.toFixed(1)},${o.r.toFixed(1)};`;
    if (key === this.arenaKey) return;
    this.arenaKey = key;
    if (this.arena) {
      this.arena.dispose();
      this.arena = null;
    }
    const arena = buildArena(this.scene, roomIndex, obstacles);
    this.arena = arena;
    const theme = arena.theme;
    this.scene.fogColor.copyFrom(theme.fog);
    // 略减雾密度，保留空气纵深同时让墙面/石板纹理可读
    this.scene.fogDensity = theme.fogDensity * 0.6;
    this.hemi.diffuse.copyFrom(theme.hemiDiffuse);
    this.hemi.groundColor.copyFrom(theme.hemiGround);
    this.hemi.intensity = 0.55 + theme.hemiIntensity * 0.9;
    this.furnace.diffuse.copyFrom(theme.furnaceColor);
    this.furnace.specular.copyFrom(theme.furnaceColor);
    this.furnace.intensity = 0.6 + theme.furnaceIntensity * 2.6;
    this.furnace.position.set(theme.furnacePosition.x, theme.furnacePosition.y, theme.furnacePosition.z);
    this.rim.intensity = 0.65 + theme.hemiIntensity * 0.55;
    this.fill.intensity = 0.42 + theme.emberGlow * 0.32;
  }

  /**
   * 桌面端轻量后处理：LDR Bloom + FXAA + 暗角（XR 中不挂载）。
   * 不使用 MSAA/HDR/颗粒/色散：软件渲染（SwiftShader/核显）下也能保持可玩的帧率，
   * 同时只让最亮的熔炉/火核轻微泛光，避免整个画面过曝。
   */
  private createPipeline(): void {
    if (this.pipeline || this.xrMode) return;
    const pipeline = new DefaultRenderingPipeline('ember-pipeline', false, this.scene, [this.camera]);
    pipeline.bloomEnabled = true;
    pipeline.bloomThreshold = 0.8;
    pipeline.bloomWeight = 0.2;
    pipeline.bloomKernel = 32;
    pipeline.bloomScale = 0.4;
    pipeline.samples = 1;
    pipeline.fxaaEnabled = true;
    pipeline.imageProcessingEnabled = true;
    pipeline.imageProcessing.contrast = 1.06;
    pipeline.imageProcessing.exposure = 1.0;
    pipeline.imageProcessing.vignetteEnabled = true;
    pipeline.imageProcessing.vignetteWeight = 1.35;
    pipeline.imageProcessing.vignetteStretch = 0.12;
    pipeline.imageProcessing.vignetteColor = new Color4(0.02, 0.008, 0.004, 1);
    this.pipeline = pipeline;
  }

  private disposePipeline(): void {
    if (!this.pipeline) return;
    this.pipeline.dispose();
    this.pipeline = null;
  }

  /* ---------------------------------------------------------------- */
  /* 玩家 / 相机                                                        */
  /* ---------------------------------------------------------------- */

  /** 桌面相机由 rig 驱动；XR 下 rig 仍同步（VR 面板挂在 rig 上，xrCamera 由 XrSession 同步）。 */
  setPlayer(x: number, z: number, yaw: number, pitch: number): void {
    this.px = x;
    this.pz = z;
    this.pyaw = yaw;
    this.pitch = pitch;
    this.rig.position.x = x;
    this.rig.position.z = z;
    this.rig.rotation.y = yaw;
    this.camera.position.y = DESKTOP_EYE_HEIGHT;
    this.camera.rotation.x = -pitch;
    this.camera.rotation.z = 0;
  }

  /** 受击时轻微镜头反馈（仅视觉，不参与判定）。 */
  private applyCameraKick(): void {
    if (this.xrMode) return;
    const hurt = this.hurtT * this.hurtT;
    const parry = this.parryT * this.parryT;
    const dash = this.dashT * this.dashT;
    const hitKick = (this.hitT * this.hitT * 0.55 + this.critT * this.critT * 0.9) * 0.012;
    this.camera.rotation.x = -this.pitch - hurt * 0.045 + this.swingT * 0.012 - hitKick;
    this.camera.rotation.z = hurt * 0.035 * Math.sin(this.hurtT * 30) - parry * 0.02;
    this.camera.position.y = DESKTOP_EYE_HEIGHT + this.swingT * 0.012 - dash * 0.05 + hitKick * 0.25;
  }

  attachDesktopWeapons(): void {
    this.weapons.swordRoot.parent = this.camera;
    this.weapons.shieldRoot.parent = this.camera;
    this.weapons.swordRoot.position.set(0.44, -0.46, 0.86);
    this.weapons.swordRoot.rotation.set(-0.36, 0.24, -0.28);
    this.weapons.swordRoot.scaling.set(0.86, 0.86, 0.86);
    this.weapons.shieldRoot.position.set(-0.42, -0.44, 0.74);
    this.weapons.shieldRoot.rotation.set(0.1, 0.42, 0.1);
    this.weapons.shieldRoot.scaling.set(0.74, 0.74, 0.74);
  }

  /** XR 中把剑/盾挂到控制器节点（右手剑、左手盾）。 */
  attachXrWeapons(left: AbstractMesh | null, right: AbstractMesh | null): void {
    if (right) {
      this.weapons.swordRoot.parent = right;
      this.weapons.swordRoot.position.set(0, -0.02, 0.02);
      this.weapons.swordRoot.rotation.set(-0.62, 0, 0.12);
      this.weapons.swordRoot.scaling.set(0.9, 0.9, 0.9);
    }
    if (left) {
      this.weapons.shieldRoot.parent = left;
      this.weapons.shieldRoot.position.set(0, 0.02, 0.04);
      this.weapons.shieldRoot.rotation.set(0.05, 0, 0.05);
      this.weapons.shieldRoot.scaling.set(0.82, 0.82, 0.82);
    }
  }

  /**
   * 读取当前 XR 实体剑刃在战斗世界 (x,z) 平面的剑根与剑尖投影。
   * swordRoot 挂在右手控制器下，其局部 +Z 即剑刃方向；使用含缩放/旋转/rig 位姿的世界矩阵，
   * 因此得到的是看得见的剑刃位置，而不是玩家朝向或控制器中心。仅 XR 且控制器挂点就绪时返回样本。
   */
  getSwordBladeContact(): BladeContact | null {
    if (!this.xrMode) return null;
    const root = this.weapons.swordRoot;
    if (!root.isEnabled() || root.parent === null) return null;
    const world = root.computeWorldMatrix(true);
    const base = Vector3.TransformCoordinates(new Vector3(0, 0, 0.24), world);
    const tip = Vector3.TransformCoordinates(new Vector3(0, 0, 1.45), world);
    if (
      !Number.isFinite(base.x) ||
      !Number.isFinite(base.z) ||
      !Number.isFinite(tip.x) ||
      !Number.isFinite(tip.z)
    ) {
      return null;
    }
    return { baseX: base.x, baseZ: base.z, tipX: tip.x, tipZ: tip.z };
  }

  setXrMode(active: boolean): void {
    if (this.xrMode === active) return;
    this.swordTrail.setEnabled(false);
    this.trailFresh = false;
    this.xrMode = active;
    if (active) {
      // VR 使用立体渲染，桌面后处理链必须释放；退出后再重建
      this.disposePipeline();
      this.floats.clear();
      this.weapons.swordRoot.setEnabled(true);
      this.weapons.shieldRoot.setEnabled(true);
      // 控制器节点尚未就绪前先挂在 rig 原点，避免武器闪现在桌面相机旁
      if (this.weapons.swordRoot.parent === this.camera) this.weapons.swordRoot.parent = this.rig;
      if (this.weapons.shieldRoot.parent === this.camera) this.weapons.shieldRoot.parent = this.rig;
    } else {
      this.attachDesktopWeapons();
      this.createPipeline();
    }
  }

  /* ---------------------------------------------------------------- */
  /* 事件消费（由 main 在 update / chooseUpgrade 之后立即调用）           */
  /* ---------------------------------------------------------------- */

  consumeEvents(events: readonly GameEvent[]): void {
    for (const ev of events) {
      switch (ev.type) {
        case 'attack':
          this.swingT = 1;
          this.swingDir = -this.swingDir;
          this.trailFresh = true;
          {
            const factor = ev.speedFactor ?? 1;
            this.speedGlow = Math.max(this.speedGlow * 0.4, Math.max(0, Math.min(1, (factor - 1) / 0.8)));
          }
          break;
        case 'hit':
          this.hitT = Math.max(this.hitT, 0.85);
          break;
        case 'crit':
          this.hitT = 1;
          this.critT = 1;
          break;
        case 'parry':
          this.parryT = 1;
          this.flashT = Math.max(this.flashT, 0.4);
          break;
        case 'block':
          this.flashT = Math.max(this.flashT, 0.25);
          break;
        case 'playerHit':
          this.hurtT = 1;
          break;
        case 'skill':
          this.dashT = 1;
          this.skillT = 1;
          break;
        case 'swordQi':
          this.swordQiT = 1;
          this.flashT = Math.max(this.flashT, 0.35);
          break;
        case 'deflect':
          // 弹刀：瞬间高亮 + 命中停顿感（金属火花由 effects 绘制）
          this.flashT = Math.max(this.flashT, 0.4);
          this.hitT = Math.max(this.hitT, 0.7);
          break;
        case 'finisher':
          // 烈焰回旋斩：全屏闪光 + 暴击级刀光高亮
          this.critT = 1;
          this.hitT = 1;
          this.flashT = Math.max(this.flashT, 0.5);
          break;
        case 'heal':
          this.healT = 1;
          break;
        case 'enemyDeath':
          // 死亡爆散由 syncEnemies 的消失检测 + 地面环表现
          break;
        default:
          break;
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* 每帧同步                                                           */
  /* ---------------------------------------------------------------- */

  sync(state: RunState | null, dt: number, time: number): void {
    // 计时衰减
    const decay = (v: number, rate: number): number => (v > 0 ? Math.max(0, v - dt * rate) : 0);
    this.swingT = decay(this.swingT, 4.4);
    this.speedGlow = decay(this.speedGlow, 2.4);
    this.dashT = decay(this.dashT, 3.4);
    this.hurtT = decay(this.hurtT, 3.0);
    this.parryT = decay(this.parryT, 2.6);
    this.healT = decay(this.healT, 1.6);
    this.skillT = decay(this.skillT, 1.8);
    this.swordQiT = decay(this.swordQiT, 1.7);
    this.flashT = decay(this.flashT, 2.5);
    this.hitT = decay(this.hitT, 5.2);
    this.critT = decay(this.critT, 2.8);

    const blocking = !!state && state.phase === 'combat' && state.player.blocking;
    const blockTarget = blocking ? 1 : 0;
    const rate = blockTarget > this.blockAmt ? 12 : 8;
    this.blockAmt += (blockTarget - this.blockAmt) * Math.min(1, dt * rate);

    // 竞技场 / 环境
    if (this.arena) this.arena.updateFlicker(time);
    const lobby = !state;
    this.embers.update(dt, time, ARENA.halfSize + 1.5);
    this.embers.mesh.setEnabled(true);

    this.fx.begin();
    if (state) {
      this.syncEnemies(state, dt, time);
      this.syncProjectiles(state, dt, time);
      this.syncSwordQiWaves(state.swordQiWaves);
      this.syncEffects(state.effects, time);
    } else {
      this.clearEnemiesImmediate();
      this.releaseAllProjectiles();
    }
    this.fx.end();

    this.applyWeaponPose(time);
    this.applyCameraKick();

    // DOM 浮字（XR 中不可见，已清空）
    if (!this.xrMode && state) {
      this.floats.sync(state.effects, (x, y, z, out) => this.project(x, y, z, out), this.px, this.pz);
    } else if (this.xrMode) {
      this.floats.clear();
    }
    void lobby;
  }

  /* ---------------------------- 敌人 ---------------------------- */

  private createEnemySlot(e: EnemyState): EnemySlot {
    const visual = this.factory.create(e.kind, `enemy-${e.id}-${e.kind}`);
    let barBg: Mesh | null = null;
    let barFill: Mesh | null = null;
    let barFillMat: StandardMaterial | null = null;
    if (!e.isBoss) {
      barBg = CreatePlane(`enemy-bar-bg-${e.id}`, { width: BAR_WIDTH + 0.06, height: BAR_HEIGHT + 0.04 }, this.scene);
      barBg.material = this.barBgMat;
      barBg.billboardMode = Mesh.BILLBOARDMODE_ALL;
      barBg.isPickable = false;
      barBg.alwaysSelectAsActiveMesh = true;
      barFill = CreatePlane(`enemy-bar-fill-${e.id}`, { width: BAR_WIDTH, height: BAR_HEIGHT }, this.scene);
      // 每个敌人独立填充材质，否则血条颜色会被最后一个同步的敌人覆盖。
      barFillMat = createGlowMaterial(this.scene, `hp-bar-fill-${e.id}`, PALETTE.amber.clone(), 0.96, true);
      barFill.material = barFillMat;
      barFill.billboardMode = Mesh.BILLBOARDMODE_ALL;
      barFill.isPickable = false;
      barFill.alwaysSelectAsActiveMesh = true;
      barFill.setPivotPoint(new Vector3(-BAR_WIDTH / 2, 0, 0));
    }
    visual.root.rotation.y = e.yaw;
    visual.root.position.set(e.x, visual.hover, e.z);
    const slot: EnemySlot = {
      visual,
      barBg,
      barFill,
      barFillMat,
      seen: true,
      lastHp: e.hp,
      hitFlash: 0,
      spawnT: 0,
      dieT: 0,
      x: e.x,
      z: e.z,
      burnSparkAcc: 0,
    };
    return slot;
  }

  private disposeEnemySlot(slot: EnemySlot): void {
    slot.visual.dispose();
    slot.barBg?.dispose();
    slot.barFill?.dispose();
    slot.barFillMat?.dispose();
  }

  private clearEnemiesImmediate(): void {
    if (this.enemySlots.size === 0) return;
    for (const slot of this.enemySlots.values()) this.disposeEnemySlot(slot);
    this.enemySlots.clear();
  }

  private syncEnemies(state: RunState, dt: number, time: number): void {
    for (const slot of this.enemySlots.values()) slot.seen = false;

    const enemies = state.enemies;
    for (let i = 0; i < enemies.length; i++) {
      const e = enemies[i] as EnemyState;
      let slot = this.enemySlots.get(e.id);
      if (!slot) {
        slot = this.createEnemySlot(e);
        this.enemySlots.set(e.id, slot);
      }
      slot.seen = true;
      slot.dieT = 0;
      if (e.hp < slot.lastHp - 0.001) slot.hitFlash = 1;
      slot.lastHp = e.hp;
      slot.x = e.x;
      slot.z = e.z;

      const visual = slot.visual;
      const windup = e.state === 'windup';
      const prog = windup && e.windupDuration > 0 ? 1 - e.windupRemaining / e.windupDuration : 0;
      const frozen = e.frozenRemaining > 0;
      const slowed = e.slowRemaining > 0 && e.slowStacks > 0;
      const burning = e.burnRemaining > 0 && e.burnStacks > 0;

      // 位置 / 朝向
      slot.spawnT = Math.min(1, slot.spawnT + dt * 4.5);
      const hoverBob = e.kind === 'cinder' ? Math.sin(time * 2.1 + e.id * 1.7) * 0.09 : 0;
      const idleY = e.kind === 'boss' ? Math.sin(time * 1.3) * 0.03 : 0;
      // 蓄力时向后「收力」、出手后的 recover 阶段向前「扑出」：纯视觉位移，不碰逻辑坐标与碰撞
      const recoverDur = Math.max(0.001, e.recoverRemaining > 0 ? e.recoverRemaining : 0.001);
      const lungeK = e.state === 'recover' ? Math.max(0, 1 - recoverDur / 0.45) : 0;
      const pushZ =
        (e.state === 'windup' ? -0.2 * prog : 0) +
        (e.state === 'recover' ? 0.26 * lungeK : 0) +
        (e.state === 'stagger' ? -0.1 : 0);
      const runBob = e.kind === 'stalker' && e.state === 'chase' ? Math.abs(Math.sin(time * 9 + e.id)) * 0.06 : 0;
      visual.root.position.set(
        e.x + Math.sin(e.yaw) * pushZ,
        visual.hover + hoverBob + idleY + runBob,
        e.z + Math.cos(e.yaw) * pushZ,
      );
      visual.root.rotation.y = e.yaw;
      // 前倾 / 后仰（只动轻微 pitch，不破坏朝向）
      let lean = 0;
      if (e.state === 'windup') lean = 0.1 + 0.06 * Math.sin(time * 26);
      else if (e.state === 'stagger') lean = -0.16;
      else if (e.state === 'recover') lean = 0.06;
      if (frozen) lean = 0;
      visual.root.rotation.x = lean;
      // 轻微的重心摇摆 / 蓄力扭身，打破“建模雕像”感（不改变碰撞与朝向）
      visual.root.rotation.z =
        e.state === 'stagger'
          ? Math.sin(time * 7.5 + e.id * 1.1) * 0.085
          : e.state === 'windup'
            ? Math.sin(time * 3.4 + e.id) * 0.055 + lean * 0.3
            : Math.sin(time * 1.9 + e.id * 1.3) * 0.028;
      const spawnS = 0.55 + 0.45 * easeOut(slot.spawnT);
      const enrage = e.isBoss && e.phase === 2 ? 1.06 + 0.025 * Math.sin(time * 7) : 1;
      const pop = 1 + slot.hitFlash * 0.04;
      visual.root.scaling.set(spawnS * pop * enrage, spawnS * pop * enrage, spawnS * pop * enrage);

      // 受击闪白衰减
      if (slot.hitFlash > 0) slot.hitFlash = Math.max(0, slot.hitFlash - dt * 5.5);

      // 材质反馈
      const mats = visual.mats;
      const base = visual.base;
      const flash = slot.hitFlash;
      const glowBoost = e.isBoss && e.phase === 2 ? 1.45 + 0.2 * Math.sin(time * 9) : 1;
      for (const g of GROUPS) {
        const mat = mats[g];
        if (mat) this.applyGroupFeedback(mat, base[g], g, {
        flash,
        frozen,
        slowed,
        burning,
        glowBoost,
        windup,
        time,
      });
      }

      // 世界血条
      if (slot.barBg && slot.barFill) {
        const ratio = e.maxHp > 0 ? Math.max(0, Math.min(1, e.hp / e.maxHp)) : 0;
        const scale = enemyBarScale(Math.hypot(e.x - this.px, e.z - this.pz));
        const barY = enemyBarY(visual.top, scale);
        slot.barBg.position.set(e.x, barY, e.z);
        slot.barBg.scaling.set(scale, scale, scale);
        slot.barFill.position.set(e.x, barY, e.z);
        slot.barFill.scaling.set(Math.max(0.001, ratio * scale), scale, scale);
        if (slot.barFillMat) toColorRatio(slot.barFillMat.emissiveColor, ratio);
        slot.barBg.setEnabled(true);
        slot.barFill.setEnabled(true);
      }

      // 预警圈
      if (windup && e.pendingAttack) this.drawTelegraph(e, time, prog);

      // 脚下存在感光环：随呼吸微弱脉动，让敌人「立」在地面上；蓄力时转为琥珀色示警
      const presenceR = PRESENCE_RADIUS[e.kind];
      const presAlpha = windup ? 0.38 : 0.12 + 0.05 * Math.sin(time * 2.4 + e.id * 1.7);
      this.fx.ring(
        e.x,
        e.z,
        presenceR * (1 + (windup ? 0.08 * Math.sin(time * 20) : 0)),
        this.tmpGlow(windup ? PALETTE.amber : PALETTE.darkRed, windup ? 1.5 : 1.7),
        presAlpha,
        0.04,
      );

      // 灼烧火星（小圆点，随时间抖动）
      if (burning) {
        slot.burnSparkAcc += dt;
        const k1 = 0.5 + 0.5 * Math.sin(time * 11 + e.id);
        const k2 = 0.5 + 0.5 * Math.cos(time * 8.3 + e.id * 2);
        this.fx.disc(e.x + (k1 - 0.5) * 0.9, e.z + (k2 - 0.5) * 0.9, 0.055, this.tmpGlow(PALETTE.amberHot, 1.6), 0.85, 0.45 + k1 * 0.7);
        this.fx.disc(e.x - (k2 - 0.5) * 0.8, e.z + (k1 - 0.5) * 0.8, 0.045, this.tmpGlow(PALETTE.amber, 1.5), 0.8, 0.3 + k2 * 0.8);
      }
    }

    // 不再出现在 state 里的敌人：短暂爆散后销毁
    for (const [id, slot] of this.enemySlots) {
      if (slot.seen) continue;
      if (slot.dieT <= 0) {
        slot.dieT = 0.3;
        const c = this.tmpA;
        c.copyFrom(PALETTE.amberHot);
        this.fx.ring(slot.x, slot.z, 0.55, c, 0.85);
        c.copyFrom(PALETTE.darkRed);
        this.fx.disc(slot.x, slot.z, 0.7, c, 0.45);
        if (slot.barBg) slot.barBg.setEnabled(false);
        if (slot.barFill) slot.barFill.setEnabled(false);
      }
      slot.dieT -= dt;
      if (slot.dieT <= 0) {
        this.disposeEnemySlot(slot);
        this.enemySlots.delete(id);
        continue;
      }
      const k = Math.max(0, slot.dieT / 0.3);
      const s = k * k * 1.15;
      slot.visual.root.scaling.set(s, s * (0.7 + 0.3 * k), s);
      slot.visual.root.rotation.x += dt * 5;
      slot.visual.root.position.y += dt * 0.9 * k;
    }
  }

  private readonly tmpGlow = (c: Color3, k: number): Color3 => {
    this.tmpB.copyFrom(c).scaleInPlace(k);
    return this.tmpB;
  };

  /** 从某点指向玩家（≈相机）的水平朝向角，供竖立冲击环转向观察者。 */
  private readonly facingYaw = (x: number, z: number): number => Math.atan2(this.px - x, this.pz - z);

  private applyGroupFeedback(
    mat: StandardMaterial,
    base: { diffuse: Color3; emissive: Color3 },
    group: GroupKey,
    f: {
      flash: number;
      frozen: boolean;
      slowed: boolean;
      burning: boolean;
      glowBoost: number;
      windup: boolean;
      time: number;
    },
  ): void {
    const em = mat.emissiveColor;
    const ci = this.tmpA;
    em.copyFrom(base.emissive);
    mat.diffuseColor.copyFrom(base.diffuse);

    if (group === 'glow') {
      let tintK = 0;
      if (f.frozen) {
        ci.copyFrom(PALETTE.frost).scaleInPlace(1.5);
        tintK = 1;
      } else if (f.burning) {
        ci.copyFrom(PALETTE.amberHot).scaleInPlace(1.4);
        tintK = 0.85;
      } else if (f.slowed) {
        ci.copyFrom(PALETTE.frost).scaleInPlace(1.1);
        tintK = 0.5;
      } else if (f.glowBoost !== 1) {
        ci.copyFrom(base.emissive).scaleInPlace(f.glowBoost);
        tintK = 1;
      }
      if (tintK > 0) mixRGB(em, em, ci, tintK);
      if (f.flash > 0) {
        ci.copyFrom(PALETTE.warmWhite).scaleInPlace(2.0);
        mixRGB(em, em, ci, f.flash);
      }
      mat.alpha = f.windup ? 0.78 + 0.22 * Math.abs(Math.sin(f.time * 22)) : 1;
      return;
    }

    // body / accent 组
    let tintK = 0;
    if (f.frozen) {
      ci.copyFrom(PALETTE.frost).scaleInPlace(group === 'body' ? 0.9 : 1.2);
      tintK = group === 'body' ? 0.62 : 0.9;
    } else if (f.burning) {
      ci.copyFrom(PALETTE.amber).scaleInPlace(1.15);
      tintK = group === 'accent' ? 0.72 : 0.3;
    } else if (f.slowed) {
      ci.copyFrom(PALETTE.frost).scaleInPlace(0.6);
      tintK = group === 'body' ? 0.3 : 0.45;
    }
    if (tintK > 0) mixRGB(em, em, ci, tintK);
    if (f.flash > 0) {
      ci.copyFrom(PALETTE.warmWhite).scaleInPlace(group === 'body' ? 0.9 : 0.6);
      mixRGB(em, em, ci, f.flash * 0.85);
      ci.copyFrom(PALETTE.warmWhite);
      mixRGB(mat.diffuseColor, mat.diffuseColor, ci, f.flash * 0.4);
    }
  }

  private drawTelegraph(e: EnemyState, time: number, prog: number): void {
    const pulse = telegraphPulse(e.windupRemaining, e.windupDuration, time);
    const attack = e.pendingAttack;
    const amber = this.tmpA.copyFrom(PALETTE.amber);
    const hot = this.tmpB.copyFrom(PALETTE.amberHot);
    const red = this.tmpC.copyFrom(PALETTE.darkRed).scaleInPlace(1.25);
    switch (attack) {
      case 'melee': {
        const def = (ENEMY_DEFS as Record<string, unknown>)[e.kind];
        const maybeRange = def !== null && typeof def === 'object' ? (def as { attackRange?: unknown }).attackRange : undefined;
        const range = typeof maybeRange === 'number' ? maybeRange : 1.9;
        this.fx.disc(e.x, e.z, range, red, 0.28 + 0.2 * pulse);
        this.fx.ring(e.x, e.z, range, hot, 0.55 + 0.35 * pulse, 0.08);
        break;
      }
      case 'shot': {
        this.fx.ring(e.x, e.z, 0.62 + 0.1 * Math.sin(time * 16), amber, 0.55 + 0.3 * pulse, 0.08);
        this.fx.disc(e.x, e.z, 0.36, red, 0.3 + 0.2 * pulse);
        break;
      }
      case 'slam': {
        const radius = BOSS_DEF.slam.radius;
        this.fx.disc(e.x, e.z, radius, red, 0.3 + 0.25 * pulse, 0.06);
        this.fx.ring(e.x, e.z, radius, hot, 0.7 + 0.3 * pulse, 0.09);
        const inner = Math.max(0.12, radius * (1 - prog));
        this.fx.ring(e.x, e.z, inner, amber, 0.85, 0.1);
        break;
      }
      case 'fan': {
        const count = e.phase === 2 ? BOSS_DEF.fan.countPhase2 : BOSS_DEF.fan.countPhase1;
        const spread = (BOSS_DEF.fan.halfSpreadDeg * Math.PI) / 180;
        this.fx.ring(e.x, e.z, 1.5, amber, 0.55 + 0.3 * pulse, 0.08);
        for (let i = 0; i < count; i++) {
          const t = count > 1 ? i / (count - 1) - 0.5 : 0;
          const a = e.yaw + t * 2 * spread;
          const dist = 4.4;
          this.fx.disc(e.x + Math.sin(a) * dist, e.z + Math.cos(a) * dist, 0.5, red, 0.3 + 0.25 * pulse, 0.065);
          this.fx.ring(e.x + Math.sin(a) * dist, e.z + Math.cos(a) * dist, 0.5, amber, 0.5 + 0.3 * pulse, 0.085);
        }
        break;
      }
      case 'ring': {
        const radius = 1.1 + prog * 11;
        this.fx.disc(e.x, e.z, 1.5, red, 0.32, 0.06);
        this.fx.ring(e.x, e.z, radius, hot, 0.4 + 0.35 * pulse, 0.09);
        this.fx.ring(e.x, e.z, radius * 0.82, amber, 0.45, 0.09);
        break;
      }
      default:
        break;
    }
  }

  private readonly tmpC = new Color3();

  /* ---------------------------- 弹丸 ---------------------------- */

  private acquireProjectileMesh(): Mesh | null {
    const reused = this.projectileFree.pop();
    if (reused) {
      reused.setEnabled(true);
      return reused;
    }
    if (this.projectileCreated >= MAX_PROJECTILES) return null;
    const mesh = createProjectileMesh(this.scene, `projectile-${this.projectileCreated}`, this.projAmberMat);
    mesh.alwaysSelectAsActiveMesh = true;
    this.projectileCreated++;
    return mesh;
  }

  private releaseProjectile(id: number, slot: ProjectileSlot): void {
    slot.seen = false;
    this.projectileSlots.delete(id);
    slot.mesh.setEnabled(false);
    this.projectileFree.push(slot.mesh);
  }

  private releaseAllProjectiles(): void {
    for (const [id, slot] of this.projectileSlots) this.releaseProjectile(id, slot);
    this.projectileSlots.clear();
  }

  private syncProjectiles(state: RunState, dt: number, time: number): void {
    for (const slot of this.projectileSlots.values()) slot.seen = false;
    const list = state.projectiles;
    for (let i = 0; i < list.length; i++) {
      const p = list[i] as ProjectileState;
      let slot = this.projectileSlots.get(p.id);
      if (!slot) {
        const mesh = this.acquireProjectileMesh();
        if (!mesh) continue;
        slot = { mesh, seen: true };
        this.projectileSlots.set(p.id, slot);
      }
      slot.seen = true;
      const mesh = slot.mesh;
      const lift = p.attack === 'ring' ? 1.5 : p.attack === 'fan' ? 1.3 : 1.05;
      mesh.position.set(p.x, lift + Math.sin(time * 9 + p.id) * 0.07, p.z);
      mesh.rotation.y += dt * (p.attack === 'ring' ? 5.5 : 9);
      mesh.rotation.x = Math.sin(time * 4 + p.id) * 0.35;
      const s = (p.attack === 'ring' ? 0.92 : 0.8) * (1 + 0.14 * Math.sin(time * 22 + p.id));
      mesh.scaling.set(s, s, s);
      mesh.material = p.attack === 'ring' ? this.projRingMat : this.projAmberMat;
    }
    for (const [id, slot] of this.projectileSlots) {
      if (!slot.seen) this.releaseProjectile(id, slot);
    }
  }

  /* ---------------------------- 特效 ---------------------------- */

  /**
   * X 型双剑气：两条交叉剑气（相对视线 ±45°）以 90° 扇形向前推进 3m。
   * 每条剑气用暖白内核 + 琥珀外晕两条发光条表现，随波前前进。
   */
  private syncSwordQiWaves(waves: readonly SwordQiWaveState[]): void {
    const core = this.tmpA;
    const halo = this.tmpB;
    core.copyFrom(PALETTE.warmWhite).scaleInPlace(1.5);
    halo.copyFrom(PALETTE.amberHot).scaleInPlace(1.5);
    for (let i = 0; i < waves.length; i++) {
      const w = waves[i] as SwordQiWaveState;
      const progress = w.distance > 0 ? Math.min(1, w.traveled / w.distance) : 1;
      const center = 0.28 + w.traveled * 0.72;
      const cx = w.x + w.dirX * center;
      const cz = w.z + w.dirZ * center;
      const perpX = w.dirZ;
      const perpZ = -w.dirX;
      const len = 1.12 + w.traveled * 0.42;
      const alpha = 0.95 - progress * 0.25;
      for (const sign of [-1, 1]) {
        const dx = w.dirX + perpX * sign;
        const dz = w.dirZ + perpZ * sign;
        const angle = Math.atan2(dx, dz);
        const ox = cx + perpX * sign * 0.16;
        const oz = cz + perpZ * sign * 0.16;
        this.fx.streak(ox, oz, angle, len * 1.08, 0.24, halo, alpha * 0.5, 0.82);
        this.fx.streak(ox, oz, angle, len, 0.1, core, alpha, 0.9);
      }
      this.fx.ring(
        w.x + w.dirX * w.traveled,
        w.z + w.dirZ * w.traveled,
        0.35 + progress * 0.35,
        halo,
        0.45 * (1 - progress * 0.5),
        0.12,
      );
    }
  }

  private syncEffects(effects: readonly EffectState[], time: number): void {
    const amber = this.tmpA;
    const hot = this.tmpB;
    const red = this.tmpC;
    for (let i = 0; i < effects.length; i++) {
      const e = effects[i] as EffectState;
      const total = e.maxTtl > 0 ? e.maxTtl : 0.001;
      const p = Math.min(1, Math.max(0, 1 - e.ttl / total));
      const fade = Math.min(1, Math.max(0, e.ttl / total));
      const r = e.radius > 0 ? e.radius : 0.6;
      switch (e.kind) {
        case 'hit':
          hot.copyFrom(PALETTE.warmWhite).scaleInPlace(1.5);
          amber.copyFrom(PALETTE.amberHot).scaleInPlace(1.3);
          this.fx.ring(e.x, e.z, r * (0.55 + 0.7 * p), amber, Math.min(1, fade * 1.6), 0.1);
          // 切口火花：从命中点向上炸开的短促火星 + 一圈面向玩家的薄气浪
          this.fx.burst(e.x, e.z, 5, 0.1, 0.5 + 0.45 * p, 0.045, hot, 0.95 * fade, 0.9, -0.6, e.id * 1.3);
          this.fx.wall(e.x, e.z, r * (0.3 + 0.45 * p), amber, 0.75 * fade, 1.0, this.facingYaw(e.x, e.z));
          break;
        case 'crit':
          hot.copyFrom(PALETTE.warmWhite).scaleInPlace(1.9);
          amber.copyFrom(PALETTE.amberHot).scaleInPlace(1.5);
          this.fx.ring(e.x, e.z, r * (0.7 + 0.9 * p), hot, Math.min(1, fade * 1.8), 0.11);
          this.fx.disc(e.x, e.z, r * (0.5 + 0.4 * p), hot, 0.25 * fade, 0.09);
          this.fx.burst(e.x, e.z, 9, 0.08, 0.9 + 0.8 * p, 0.06, amber, fade, 1.0, -0.7, e.id);
          this.fx.burst(e.x, e.z, 6, 0.2, 0.7 + 0.6 * p, 0.04, hot, 0.8 * fade, 0.12, 0, e.id * 0.6);
          this.fx.wall(e.x, e.z, r * (0.45 + 0.9 * p), hot, 0.85 * fade, 1.05, this.facingYaw(e.x, e.z));
          break;
        case 'burn':
          amber.copyFrom(PALETTE.amberHot).scaleInPlace(1.4);
          // 灼烧：向上飘升并收束的火点，而不是原地一张贴纸
          this.fx.disc(e.x, e.z, 0.3 * (1 - p * 0.55), amber, 0.55 * fade, 0.35 + p * 1.25);
          this.fx.disc(e.x + 0.12, e.z - 0.08, 0.18 * (1 - p * 0.5), amber, 0.4 * fade, 0.25 + p * 1.0);
          break;
        case 'explosion':
          hot.copyFrom(PALETTE.amberHot).scaleInPlace(1.5);
          amber.copyFrom(PALETTE.amber).scaleInPlace(1.3);
          this.fx.disc(e.x, e.z, r * (0.5 + 0.5 * p), amber, 0.5 * fade, 0.1);
          this.fx.ring(e.x, e.z, r * (0.35 + 0.75 * p), hot, Math.min(1, fade * 1.5), 0.12);
          this.fx.burst(e.x, e.z, 10, 0.15, r * (0.5 + 0.6 * p), 0.07, hot, 0.9 * fade, 0.5, -0.35, e.id);
          break;
        case 'parry':
          amber.copyFrom(PALETTE.frost).scaleInPlace(1.6);
          this.fx.ring(e.x, e.z, r * (0.4 + 0.9 * p), amber, Math.min(1, fade * 1.8), 0.12);
          this.fx.ring(e.x, e.z, r * (0.2 + 0.5 * p), amber, Math.min(1, fade * 1.3), 0.13);
          this.fx.disc(e.x, e.z, r * (0.5 + 0.3 * p), amber, 0.22 * fade, 0.1);
          // 霜蓝气浪：竖立环面正对玩家 + 四散冰晶火星
          this.fx.wall(e.x, e.z, r * (0.6 + 0.9 * p), amber, 0.9 * fade, 1.15, this.facingYaw(e.x, e.z));
          this.fx.wall(e.x, e.z, r * (0.35 + 0.6 * p), this.tmpA.copyFrom(PALETTE.warmWhite).scaleInPlace(1.6), 0.6 * fade, 1.15, this.facingYaw(e.x, e.z));
          this.fx.burst(e.x, e.z, 8, 0.15, 0.8 + 0.5 * p, 0.05, amber, fade, 1.1, 0, e.id);
          break;
        case 'block':
          hot.copyFrom(PALETTE.amber).scaleInPlace(1.2);
          this.fx.ring(e.x, e.z, r * (0.4 + 0.45 * p), hot, 0.8 * fade, 0.11);
          this.fx.wall(e.x, e.z, r * (0.4 + 0.4 * p), hot, 0.55 * fade, 1.05, this.facingYaw(e.x, e.z));
          break;
        case 'playerHurt':
          red.copyFrom(PALETTE.darkRed).scaleInPlace(1.5);
          this.fx.ring(e.x, e.z, r * (0.4 + 0.5 * p), red, 0.85 * fade, 0.11);
          this.fx.wall(e.x, e.z, r * (0.5 + 0.6 * p), red, 0.6 * fade, 1.1, this.facingYaw(e.x, e.z));
          break;
        case 'skillStart':
          amber.copyFrom(PALETTE.frost).scaleInPlace(1.3);
          this.fx.ring(e.x, e.z, r * (0.5 + 0.4 * p), amber, 0.8 * fade, 0.1);
          this.fx.burst(e.x, e.z, 6, 0.3, 0.6, 0.04, amber, 0.7 * fade, 0.2, 0, e.id);
          break;
        case 'skillEnd':
          amber.copyFrom(PALETTE.frost).scaleInPlace(1.3);
          hot.copyFrom(PALETTE.amberHot).scaleInPlace(1.4);
          this.fx.ring(e.x, e.z, r * (0.7 + 0.3 * p), amber, 0.75 * fade, 0.1);
          this.fx.ring(e.x + (e.x - this.px) * -0.15, e.z + (e.z - this.pz) * -0.15, r * (0.4 + 0.3 * p), hot, 0.6 * fade, 0.095);
          this.fx.burst(e.x, e.z, 8, 0.25, 0.7 + 0.4 * p, 0.05, amber, 0.8 * fade, 0.25, 0, e.id);
          break;
        case 'freeze':
          amber.copyFrom(PALETTE.frost).scaleInPlace(1.4);
          this.fx.ring(e.x, e.z, r * (0.45 + 0.55 * p), amber, 0.9 * fade, 0.1);
          this.fx.ring(e.x, e.z, r * (0.25 + 0.3 * p), amber, 0.7 * fade, 0.11);
          this.fx.burst(e.x, e.z, 7, 0.2, 0.8 + 0.5 * p, 0.05, amber, 0.85 * fade, 1.0, -0.5, e.id);
          break;
        case 'swordQi':
          // 释放起手闪光（真正的 X 型剑气由 syncSwordQiWaves 绘制）
          hot.copyFrom(PALETTE.warmWhite).scaleInPlace(1.5);
          amber.copyFrom(PALETTE.amberHot).scaleInPlace(1.6);
          this.fx.ring(e.x, e.z, r * (0.35 + 0.85 * p), amber, Math.min(1, fade * 1.4), 0.14);
          this.fx.ring(e.x, e.z, r * (0.2 + 0.6 * p), hot, Math.min(1, fade * 1.2), 0.1);
          this.fx.wall(e.x, e.z, r * (0.4 + 0.7 * p), hot, 0.7 * fade, 1.05, this.facingYaw(e.x, e.z));
          break;
        case 'deflect':
          // 盾面弹刀：金白色同心环 + 中心闪斑，读作「金属碰撞的火花」
          hot.copyFrom(PALETTE.warmWhite).scaleInPlace(1.8);
          amber.copyFrom(PALETTE.amberHot).scaleInPlace(1.5);
          this.fx.ring(e.x, e.z, r * (0.45 + 0.5 * p), hot, Math.min(1, fade * 2), 0.2);
          this.fx.ring(e.x, e.z, r * (0.25 + 0.35 * p), amber, Math.min(1, fade * 1.6), 0.16);
          this.fx.disc(e.x, e.z, r * (0.2 + 0.25 * p), hot, 0.35 * fade, 0.1);
          // 朝玩家方向扇形溅射的火花 + 正对玩家的盾面气浪
          const fyaw = this.facingYaw(e.x, e.z);
          this.fx.burst(e.x, e.z, 7, 0.12, 0.9 + 0.6 * p, 0.05, hot, fade, 1.15, -0.25, fyaw - 0.9);
          this.fx.wall(e.x, e.z, r * (0.5 + 0.7 * p), hot, 0.9 * fade, 1.15, fyaw);
          break;
        case 'finisher':
          // 烈焰回旋斩：暗红火盘扩散 + 双层金白冲击环 + 一圈向外窜起的火舌 + 正对玩家的气浪
          hot.copyFrom(PALETTE.warmWhite).scaleInPlace(1.7);
          amber.copyFrom(PALETTE.amberHot).scaleInPlace(1.6);
          red.copyFrom(PALETTE.darkRed).scaleInPlace(1.4);
          this.fx.disc(e.x, e.z, r * (0.3 + 0.65 * p), red, 0.4 * fade, 0.07);
          this.fx.ring(e.x, e.z, r * (0.2 + 0.85 * p), amber, Math.min(1, fade * 1.8), 0.14);
          this.fx.ring(e.x, e.z, r * (0.1 + 0.6 * p), hot, Math.min(1, fade * 1.5), 0.13);
          this.fx.ring(e.x, e.z, 0.8 + p * r * 0.5, hot, Math.min(1, fade * 1.2), 0.15);
          this.fx.burst(e.x, e.z, 14, r * (0.15 + 0.55 * p), r * 0.5, 0.16, amber, Math.min(1, fade * 1.4), 0.75, -0.5, p * 1.2);
          this.fx.burst(e.x, e.z, 10, r * (0.1 + 0.7 * p), r * 0.35, 0.06, hot, 0.85 * fade, 0.14, 0, -p * 0.9);
          this.fx.wall(e.x, e.z, r * (0.4 + 0.8 * p), amber, 0.7 * fade, 1.25, this.facingYaw(e.x, e.z));
          break;
        case 'slam':
          hot.copyFrom(PALETTE.amberHot).scaleInPlace(1.5);
          red.copyFrom(PALETTE.darkRed).scaleInPlace(1.5);
          this.fx.disc(e.x, e.z, r * (0.55 + 0.5 * p), hot, 0.4 * fade, 0.1);
          this.fx.ring(e.x, e.z, r * (0.5 + 0.6 * p), red, Math.min(1, fade * 1.5), 0.13);
          this.fx.burst(e.x, e.z, 12, r * (0.2 + 0.4 * p), r * 0.45, 0.09, hot, 0.8 * fade, 0.5, -0.3, e.id);
          break;
        case 'phase':
          hot.copyFrom(PALETTE.amberHot).scaleInPlace(1.7);
          red.copyFrom(PALETTE.darkRed).scaleInPlace(1.5);
          this.fx.ring(e.x, e.z, r * (0.3 + 0.85 * p), hot, Math.min(1, fade * 1.6), 0.12);
          this.fx.ring(e.x, e.z, r * (0.6 + 0.4 * p), red, Math.min(1, fade * 1.4), 0.11);
          this.fx.disc(e.x, e.z, r * (0.4 + 0.5 * p), hot, 0.25 * fade, 0.09);
          this.fx.burst(e.x, e.z, 12, r * (0.2 + 0.5 * p), r * 0.6, 0.1, hot, 0.9 * fade, 1.0, -0.45, e.id);
          this.fx.wall(e.x, e.z, r * (0.5 + 0.8 * p), hot, 0.6 * fade, 1.6, this.facingYaw(e.x, e.z));
          break;
        case 'death':
          amber.copyFrom(PALETTE.amberHot).scaleInPlace(1.5);
          red.copyFrom(PALETTE.darkRed).scaleInPlace(1.5);
          this.fx.disc(e.x, e.z, r * (0.4 + 0.55 * p), red, 0.5 * fade, 0.085);
          this.fx.ring(e.x, e.z, r * (0.35 + 0.95 * p), amber, Math.min(1, fade * 1.5), 0.11);
          // 死亡爆散：余烬向上升腾 + 向四周飞散的火星
          this.fx.burst(e.x, e.z, 9, 0.15, 0.9 + 0.9 * p, 0.06, amber, fade, 0.9 + p * 0.5, -0.75, e.id);
          this.fx.burst(e.x, e.z, 6, 0.2, 0.8 + 0.7 * p, 0.045, hot, 0.8 * fade, 0.15, 0, e.id * 0.7);
          break;
        case 'heal':
          hot.copyFrom(PALETTE.amberHot).scaleInPlace(1.2);
          this.fx.ring(e.x, e.z, r * (0.4 + 0.5 * p), hot, 0.8 * fade, 0.09);
          this.fx.burst(e.x, e.z, 6, 0.3, 0.6, 0.04, this.tmpA.copyFrom(PALETTE.amberHot).scaleInPlace(1.2), 0.6 * fade, 0.5 + p * 0.9, -0.9, e.id);
          break;
        default:
          amber.copyFrom(PALETTE.amber);
          this.fx.ring(e.x, e.z, r * (0.4 + 0.5 * p), amber, 0.6 * fade, 0.09);
          break;
      }
    }
    // 非特效类的短暂反馈：格挡/弹反/治疗的弧光固定环绕玩家
    if (this.parryT > 0.02) {
      amber.copyFrom(PALETTE.frost).scaleInPlace(1.6);
      this.fx.ring(this.px, this.pz, 1.1 + 0.7 * (1 - this.parryT), amber, Math.min(1, this.parryT * 1.4), 0.12);
    }
    if (this.flashT > 0.02 && this.parryT <= 0.02) {
      hot.copyFrom(PALETTE.amber).scaleInPlace(1.2);
      this.fx.ring(this.px, this.pz, 1.05, hot, Math.min(0.6, this.flashT * 1.2), 0.105);
    }
    if (this.healT > 0.03) {
      hot.copyFrom(PALETTE.amberHot).scaleInPlace(1.3);
      this.fx.ring(this.px, this.pz, 0.6 + 0.9 * (1 - this.healT), hot, this.healT * 0.7, 0.1);
    }
    void time;
  }

  /* ---------------------------- 武器动画 ---------------------------- */

  private applyWeaponPose(time: number): void {
    const w = this.weapons;
    const swingActive = this.swingT > 0.001;
    const p = 1 - this.swingT; // 0 → 1
    const arc = swingActive ? Math.sin(Math.PI * Math.min(1, p * 1.15)) : 0;
    const impact = Math.max(this.hitT, this.critT);

    // 剑刃亮度（挥砍 / 命中 / 暴击叠亮，命中瞬间向暖白偏移）
    w.bladeMat.emissiveColor.copyFrom(PALETTE.amber);
    w.bladeMat.emissiveColor.scaleInPlace(
      0.9 + arc * 0.9 + this.swordQiT * 1.5 + this.parryT * 0.3 + impact * 1.2 + this.critT * 1.1 + this.speedGlow * 1.2,
    );
    if (this.speedGlow > 0.02) {
      this.tmpA.copyFrom(w.bladeMat.emissiveColor);
      mixRGB(w.bladeMat.emissiveColor, this.tmpA, PALETTE.warmWhite, Math.min(0.45, this.speedGlow * 0.4));
    }
    if (impact > 0.01) {
      this.tmpA.copyFrom(w.bladeMat.emissiveColor);
      mixRGB(w.bladeMat.emissiveColor, this.tmpA, PALETTE.warmWhite, Math.min(0.72, this.hitT * 0.35 + this.critT * 0.5));
    }
    w.pommelMat.emissiveColor.copyFrom(PALETTE.amberHot);
    w.pommelMat.emissiveColor.scaleInPlace(0.85 + arc * 0.4 + impact * 1.3 + this.critT * 1.3);

    // 盾
    w.shieldOutlineMat.emissiveColor.copyFrom(PALETTE.frost);
    w.shieldOutlineMat.emissiveColor.scaleInPlace(0.85 + this.blockAmt * 0.35 + this.parryT * 1.4 + impact * 0.55);
    w.shieldFillMat.emissiveColor.copyFrom(PALETTE.frost);
    w.shieldFillMat.emissiveColor.scaleInPlace(0.8 + this.blockAmt * 0.5 + this.parryT * 1.2 + impact * 0.4);
    w.shieldFillMat.alpha = 0.1 + this.blockAmt * 0.42 + this.parryT * 0.3;
    w.gemMat.emissiveColor.copyFrom(PALETTE.frost);
    w.gemMat.emissiveColor.scaleInPlace(0.9 + this.blockAmt * 0.4 + this.parryT * 1.2 + impact * 1.7 + this.critT * 1.5);

    if (this.xrMode) {
      // XR：剑/盾挂在控制器节点上，本地只做挥砍/格挡的小幅姿态
      const sw = w.swordRoot;
      sw.position.z = 0.02 + arc * 0.1 - this.blockAmt * 0.02;
      sw.rotation.x = -0.62 - arc * 1.05 - this.blockAmt * 0.25 + this.swingT * 0.12;
      sw.rotation.z = 0.12 + arc * 0.55 * this.swingDir;
      sw.rotation.y = -arc * 0.35 * this.swingDir;
      const sh = w.shieldRoot;
      sh.position.z = 0.04 + this.blockAmt * 0.08;
      sh.position.y = 0.02 + this.blockAmt * 0.1 - this.parryT * 0.03;
      sh.rotation.x = 0.05 + this.blockAmt * 0.5 - this.parryT * 0.3;
      w.shieldRoot.setEnabled(true);
      w.swordRoot.setEnabled(true);
      this.updateSwordTrail(arc);
      return;
    }

    // 桌面：挂在相机下，做小幅呼吸 / 挥砍 / 格挡抬起 / 冲刺后收
    const bob = Math.sin(time * 2.1) * 0.012;
    const bob2 = Math.cos(time * 1.6) * 0.01;
    const sw = w.swordRoot;
    sw.setEnabled(true);
    sw.position.set(
      0.44 + bob2 * 0.4 - arc * 0.34 * this.swingDir + this.healT * 0.02,
      -0.46 + bob - arc * 0.08 + this.dashT * 0.1 - this.blockAmt * 0.025,
      0.86 - arc * 0.16 - this.dashT * 0.2 + this.blockAmt * 0.055,
    );
    sw.rotation.set(-0.36 - arc * 0.12 + this.dashT * 0.14, 0.24 - arc * 1.05 * this.swingDir, -0.28 - arc * 0.42 * this.swingDir);
    sw.scaling.set(0.86, 0.86, 0.86);

    const sh = w.shieldRoot;
    const showShield = this.blockAmt > 0.02 || this.parryT > 0.02;
    sh.setEnabled(showShield);
    if (showShield) {
      sh.position.set(-0.42 + 0.1 * this.blockAmt, -0.44 + bob2 + 0.19 * this.blockAmt, 0.74 + 0.15 * this.blockAmt);
      sh.rotation.set(0.1 - 0.08 * this.blockAmt, 0.42 - 0.3 * this.blockAmt, 0.1 + this.parryT * 0.25);
      const s = 0.6 + 0.18 * this.blockAmt + this.parryT * 0.08;
      sh.scaling.set(s, s, s);
    }
    this.updateSwordTrail(arc);
  }

  /**
   * 更新单网格剑刃残影。TrailMesh 在世界空间记录剑尖轨迹，所以桌面与 XR 共用；
   * 只在挥砍窗口内更新并显示，下一次 attack 事件重置历史，避免“粘住”或拖出长线。
   */
  private updateSwordTrail(arc: number): void {
    const trail = this.swordTrail;
    if (this.trailFresh) {
      this.trailFresh = false;
      this.swordTrailTip.computeWorldMatrix(true);
      trail.reset();
    }
    if (this.swingT > 0.01) {
      if (!trail.isEnabled()) trail.setEnabled(true);
      // 确保使用本帧刚设置好的手持姿态（XR 控制器位姿由 WebXR 更新）。
      this.swordTrailTip.computeWorldMatrix(true);
      trail.update();
      this.swordTrailMat.emissiveColor.copyFrom(PALETTE.amberHot);
      const heat = 1.45 + this.critT * 1.4 + this.hitT * 0.5 + arc * 0.35 + this.speedGlow * 0.9;
      this.swordTrailMat.emissiveColor.scaleInPlace(heat);
      if (this.critT > 0.05) {
        this.tmpA.copyFrom(this.swordTrailMat.emissiveColor);
        mixRGB(this.swordTrailMat.emissiveColor, this.tmpA, PALETTE.warmWhite, Math.min(0.6, this.critT * 0.55));
      }
      this.swordTrailMat.alpha = Math.min(0.9, 0.08 + this.swingT * 0.9);
    } else if (trail.isEnabled()) {
      trail.setEnabled(false);
    }
  }

  /* ---------------------------------------------------------------- */
  /* 投影 / 统计 / 清理                                                 */
  /* ---------------------------------------------------------------- */

  project(x: number, y: number, z: number, out: { x: number; y: number }): boolean {
    const rw = this.engine.getRenderWidth();
    const rh = this.engine.getRenderHeight();
    if (rw <= 0 || rh <= 0) return false;
    this.scene.updateTransformMatrix();
    const camera = this.scene.activeCamera ?? this.camera;
    const vp = camera.viewport.toGlobal(rw, rh);
    this.tmpP.set(x, y, z);
    const v = Vector3.ProjectToRef(this.tmpP, Matrix.IdentityReadOnly, this.scene.getTransformMatrix(), vp, this.tmpScreen);
    if (v.z < 0 || v.z > 1) return false;
    const cw = this.canvas.clientWidth || rw;
    const ch = this.canvas.clientHeight || rh;
    out.x = (v.x * cw) / rw;
    out.y = (v.y * ch) / rh;
    return out.x > -80 && out.x < cw + 80 && out.y > -80 && out.y < ch + 80;
  }

  /** 当前启用中的网格数（性能面板用）。 */
  meshCount(): number {
    let n = 0;
    const meshes = this.scene.meshes;
    for (let i = 0; i < meshes.length; i++) {
      const m = meshes[i];
      if (m && m.isEnabled()) n++;
    }
    return n;
  }

  /** 大厅：清空战斗视觉。 */
  resetCombatVisuals(): void {
    this.clearEnemiesImmediate();
    this.releaseAllProjectiles();
    this.fx.begin();
    this.fx.end();
    this.swingT = 0;
    this.speedGlow = 0;
    this.dashT = 0;
    this.swordQiT = 0;
    this.hurtT = 0;
    this.parryT = 0;
    this.healT = 0;
    this.flashT = 0;
    this.hitT = 0;
    this.critT = 0;
    this.trailFresh = false;
    this.swordTrail.setEnabled(false);
    this.floats.clear();
  }

  /** 房间切换（新一房）：立即清掉旧敌人/弹丸/浮字，避免旧网格残留一帧。 */
  clearRoomVisuals(): void {
    this.clearEnemiesImmediate();
    this.releaseAllProjectiles();
    this.floats.clear();
    this.swingT = 0;
    this.speedGlow = 0;
    this.dashT = 0;
    this.swordQiT = 0;
    this.hurtT = 0;
    this.parryT = 0;
    this.flashT = 0;
    this.hitT = 0;
    this.critT = 0;
    this.trailFresh = false;
    this.swordTrail.setEnabled(false);
  }

  get arenaThemeIndex(): number {
    return this.arena ? this.arena.theme.index : 0;
  }

  dispose(): void {
    this.clearEnemiesImmediate();
    this.releaseAllProjectiles();
    this.disposePipeline();
    this.projectileFree.length = 0;
    this.arena?.dispose();
    this.arena = null;
    this.factory.dispose();
    this.fx.dispose();
    this.floats.dispose();
    this.swordTrail.dispose();
    this.swordTrailTip.dispose();
    this.swordTrailMat.dispose();
    this.weapons.dispose();
    this.embers.dispose();
    this.barBgMat.dispose();
    this.projAmberMat.dispose();
    this.projRingMat.dispose();
    this.frostMat.dispose();
    this.amberMat.dispose();
  }
}

/** 血条填充色：高血量琥珀，低于 30% 转暗红。 */
function toColorRatio(out: Color3, ratio: number): void {
  if (ratio > 0.55) {
    out.copyFrom(PALETTE.amber);
  } else if (ratio > 0.3) {
    mixRGB(out, PALETTE.amber, PALETTE.darkRed, (0.55 - ratio) / 0.25);
    out.r = Math.max(out.r, 0.55);
    out.g = Math.max(out.g, 0.18);
    out.b = Math.max(out.b, 0.12);
  } else {
    mixRGB(out, PALETTE.darkRed, PALETTE.amber, 0.12);
    out.r *= 1.5;
    out.g *= 1.2;
    out.b *= 1.2;
  }
}
