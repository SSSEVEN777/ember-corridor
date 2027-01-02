/**
 * WebXR（PICO 4 / xr-standard 手柄）会话封装：
 * - 惰性创建 WebXRDefaultExperience（禁用 Babylon 自带 UI / 射线选择 / 传送，避免外部资源与冲突）
 * - 进入/退出会话、body.xr-active 类、桌面相机恢复由 main 负责
 * - 每帧 poll() 输出：右手挥舞（普通攻击）与扳机按下沿（立即释放 X 型双剑气；扳机仍用于菜单确认）、
 *   左手 squeeze（格挡）、A/X（余烬冲刺）、
 *   B/Y（暂停）、右摇杆分段瞬转、左手摇杆连续平面移动（前后 + 左右横移）、
 *   右握持 + 左摇杆传送瞄准（isWalkable 校验）
 * - 手柄震动（haptics 开关由 main 控制，阈值 ≤0.6 / ≤80ms）
 */
import { WebXRDefaultExperience } from '@babylonjs/core/XR/webXRDefaultExperience';
import { WebXRState } from '@babylonjs/core/XR/webXRTypes';
import type { WebXRInputSource } from '@babylonjs/core/XR/webXRInputSource';
import type { WebXRCamera } from '@babylonjs/core/XR/webXRCamera';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh';
import type { Mesh } from '@babylonjs/core/Meshes/mesh';
import type { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import type { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import { Ray } from '@babylonjs/core/Culling/ray';
import { Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { PALETTE, createGlowMaterial } from './materials';
import { createMarkerMesh } from './models';
import { XR_MOVE_DEADZONE, stickToMove } from './xrMath';
import { SwingDetector } from './xrSwing';

export type XrPhase = 'lobby' | 'combat' | 'reward' | 'victory' | 'defeat' | 'paused';

export interface XrFrameInput {
  /** 右手扳机（button 0）按住 */
  triggerHeld: boolean;
  /** 右手扳机按下边沿（每帧仅一次） */
  triggerEdge: boolean;
  /** 左手 squeeze（button 1）按住 */
  blockHeld: boolean;
  /** A/X（button 4，任一控制器）按下边沿 */
  skillEdge: boolean;
  /** 未按扳机的一次有效右手挥舞：触发一次普通攻击（每帧仅一次） */
  meleeSwingEdge: boolean;
  /** 本次识别到挥舞时的剑刃窗口平均速度（m/s）；无有效挥舞为 0。用于挥速加伤。 */
  meleeSwingSpeed: number;
  /** B/Y（button 5，任一控制器）按下边沿 */
  pauseEdge: boolean;
  /** 右摇杆瞬转方向：+1 向右（yaw 增大），-1 向左，0 无 */
  snapDir: -1 | 0 | 1;
  /** 左摇杆连续平面移动：moveX 右为正、moveZ 前为正（相对角色 yaw，由 core 做碰撞与速度） */
  moveX: number;
  moveZ: number;
  /** 左摇杆传送瞄准是否激活 */
  teleportActive: boolean;
  teleportValid: boolean;
  /** 松开左摇杆的瞬间（仅一帧） */
  teleportRelease: boolean;
  teleportX: number;
  teleportZ: number;
}

interface GamepadLike {
  axes: ArrayLike<number>;
  buttons: ArrayLike<{ pressed?: boolean; value?: number } | undefined>;
}

interface GamepadWithHaptics extends GamepadLike {
  hapticActuators?: unknown;
  vibrationActuator?: unknown;
}

const SNAP_THRESHOLD = 0.55;
const SNAP_RELEASE = 0.3;
const SNAP_COOLDOWN = 0.25;
const TELEPORT_THRESHOLD = 0.4;
const TELEPORT_MAX_DISTANCE = 8;
const TELEPORT_STEP = 0.4;
const TELEPORT_RADIUS = 0.35;
const PULSE_MAX_STRENGTH = 0.6;
const PULSE_MAX_MS = 80;

export class XrSession {
  private experience: WebXRDefaultExperience | null = null;
  private initialized = false;
  private supportedFlag = false;
  private inXrFlag = false;
  private leftController: WebXRInputSource | null = null;
  private rightController: WebXRInputSource | null = null;

  private readonly ray = new Ray(Vector3.Zero(), new Vector3(0, 0, 1));
  private readonly marker: Mesh;
  private readonly okMat: StandardMaterial;
  private readonly badMat: StandardMaterial;

  private prevTrigger = false;
  private prevSkill = false;
  private prevPause = false;
  private readonly swing = new SwingDetector();
  private snapLatched = false;
  private snapCooldown = 0;
  /** 松开右握持结束传送后，若左摇杆仍推着，需回中一次才恢复平移，避免刚落地就继续前冲。 */
  private teleportStickLatch = false;
  /** 坐姿模式当前抬升高度（m）：按实时头高向站姿眼高平滑对齐，0 表示不抬升。 */
  private seatedLift = 0;

  /**
   * 真机 VR 专用玩家 rig：只承载核心玩家的世界 x/z 与 yaw。
   * XR 相机挂在它下面并保留 local-floor 的局部眼高/头部姿态——
   * 绝不能每帧把世界位姿写进 WebXRCamera，否则会抹掉眼高并污染参考空间。
   */
  private readonly rig: TransformNode;
  private rigCamera: WebXRCamera | null = null;
  private lastPlayerX = 0;
  private lastPlayerZ = 0;
  private lastPlayerYaw = 0;

  private teleportHeld = false;
  private lastTpX = 0;
  private lastTpZ = 0;
  private lastTpValid = false;

  private readonly frame: XrFrameInput = {
    triggerHeld: false,
    triggerEdge: false,
    blockHeld: false,
    skillEdge: false,
    meleeSwingEdge: false,
    meleeSwingSpeed: 0,
    pauseEdge: false,
    snapDir: 0,
    moveX: 0,
    moveZ: 0,
    teleportActive: false,
    teleportValid: false,
    teleportRelease: false,
    teleportX: 0,
    teleportZ: 0,
  };

  /** 控制器增减时回调（main 用来把剑/盾挂到新的手柄节点上）。 */
  onControllersChanged: (() => void) | null = null;
  /** 会话状态变化回调（main 用来切换桌面/XR 的 HUD、武器挂点）。 */
  onStateChanged: ((inXr: boolean) => void) | null = null;

  lastError: string | null = null;

  constructor(scene: Scene) {
    this.okMat = createGlowMaterial(scene, 'vr-tp-ok', PALETTE.frost.clone(), 0.95);
    this.badMat = createGlowMaterial(scene, 'vr-tp-bad', PALETTE.darkRed.scale(1.6), 0.9);
    this.marker = createMarkerMesh(scene, this.badMat);
    this.marker.setEnabled(false);
    this.rig = new TransformNode('xr-rig', scene);
    this.rig.position.set(0, 0, 0);
    this.rig.rotationQuaternion = Quaternion.Identity();
  }

  get isSupported(): boolean {
    return this.supportedFlag;
  }

  get isReady(): boolean {
    return this.experience !== null;
  }

  get isInXr(): boolean {
    return this.inXrFlag;
  }

  /** 检测当前设备/浏览器是否支持 immersive-vr（需 HTTPS 或 localhost）。 */
  async checkSupport(): Promise<boolean> {
    try {
      const xr = (navigator as unknown as { xr?: { isSessionSupported?: (mode: string) => Promise<boolean> } }).xr;
      if (!xr || typeof xr.isSessionSupported !== 'function') {
        this.supportedFlag = false;
        return false;
      }
      this.supportedFlag = await xr.isSessionSupported('immersive-vr');
    } catch {
      this.supportedFlag = false;
    }
    return this.supportedFlag;
  }

  /** 预创建 XR 体验（页面加载后调用一次）；失败时记录中文原因，不抛出。 */
  async init(scene: Scene, floorMesh: AbstractMesh): Promise<boolean> {
    if (this.initialized) return this.experience !== null;
    this.initialized = true;
    try {
      const experience = await WebXRDefaultExperience.CreateAsync(scene, {
        disableDefaultUI: true,
        // 禁用 Babylon 自带射线选择（会加载控制器模型/射线资源）；传送与扳机选择由本类处理
        disablePointerSelection: true,
        disableTeleportation: true,
        // 近交互/手部追踪默认开启：会引入 utility layer 球体与手部关节网格，本作只需要标准手柄姿态，
        // 关掉以减少 PICO 上的初始化/渲染开销
        disableNearInteraction: true,
        disableHandTracking: true,
        // 不加载 Babylon 控制器 glb 模型（默认会从外部 CDN 拉取）：本作用程序化剑/盾挂在 grip/pointer 节点上，
        // 也避免真机网络受限时产生无意义的外部请求
        inputOptions: { doNotLoadControllerMeshes: true },
        floorMeshes: [floorMesh],
      });
      this.attach(experience);
      return true;
    } catch (err) {
      this.experience = null;
      this.lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  private attach(experience: WebXRDefaultExperience): void {
    this.experience = experience;
    experience.baseExperience.onStateChangedObservable.add((state) => {
      this.handleState(state);
    });
    // 每次进入 XR 时 Babylon 都会新建/重绑 WebXRCamera，并在首帧前同步通知这里。
    // 此时把相机挂到 xr-rig 下、清掉刚复制自桌面相机的本地位姿；之后相机局部
    // position/rotation 只由 local-floor 头显姿态驱动，世界移动只改 rig。
    experience.baseExperience.onInitialXRPoseSetObservable.add((camera) => {
      this.attachXrCamera(camera);
    });
    experience.input.onControllerAddedObservable.add((source) => {
      this.trackController(source);
    });
    experience.input.onControllerRemovedObservable.add((source) => {
      this.untrackController(source);
    });
    for (const source of experience.input.controllers) this.trackController(source);
  }

  private trackController(source: WebXRInputSource): void {
    const hand = source.inputSource.handedness;
    if (hand === 'left') this.leftController = source;
    else if (hand === 'right') {
      this.rightController = source;
      this.swing.reset();
    }
    this.onControllersChanged?.();
  }

  private untrackController(source: WebXRInputSource): void {
    if (this.leftController === source) this.leftController = null;
    if (this.rightController === source) {
      this.rightController = null;
      this.swing.reset();
    }
    this.onControllersChanged?.();
  }

  private handleState(state: WebXRState): void {
    const nowInXr = state === WebXRState.IN_XR;
    if (state === WebXRState.ENTERING_XR || state === WebXRState.EXITING_XR) {
      // 过渡态：不改标志，等 IN_XR / NOT_IN_XR
      return;
    }
    if (nowInXr === this.inXrFlag) return;
    this.inXrFlag = nowInXr;
    if (!nowInXr) this.detachXrCamera();
    this.resetEdges();
    document.body.classList.toggle('xr-active', nowInXr);
    if (!nowInXr) this.hideTeleport();
    this.onStateChanged?.(nowInXr);
  }

  private resetEdges(): void {
    this.prevTrigger = false;
    this.prevSkill = false;
    this.prevPause = false;
    this.snapLatched = false;
    this.snapCooldown = 0;
    this.teleportHeld = false;
    this.lastTpValid = false;
    this.swing.reset();
  }

  get xrCamera(): WebXRCamera | null {
    return this.experience ? this.experience.baseExperience.camera : null;
  }

  /** 必须在用户手势的同步调用栈里调用（内部直接调用 enterXRAsync）。 */
  async enter(scene?: Scene, floorMesh?: AbstractMesh): Promise<void> {
    if (this.inXrFlag) return;
    if (!this.experience) {
      if (scene && floorMesh) {
        await this.init(scene, floorMesh);
      }
      if (!this.experience) {
        throw new Error(this.lastError ?? '当前设备未检测到 VR（桌面预览模式）');
      }
    }
    await this.experience.baseExperience.enterXRAsync('immersive-vr', 'local-floor');
  }

  async exit(): Promise<void> {
    if (!this.experience || !this.inXrFlag) return;
    try {
      await this.experience.baseExperience.exitXRAsync();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    }
  }

  getControllerNode(hand: 'left' | 'right'): AbstractMesh | null {
    const source = hand === 'left' ? this.leftController : this.rightController;
    if (!source) return null;
    return source.grip ?? source.pointer ?? null;
  }

  /** 右手瞄准射线（世界空间）；无右手控制器时返回 false。供 VR 面板选择使用。 */
  getAimRay(origin: Vector3, direction: Vector3): boolean {
    const source = this.rightController;
    if (!source) return false;
    try {
      source.getWorldPointerRayToRef(this.ray, true);
    } catch {
      return false;
    }
    origin.copyFrom(this.ray.origin);
    direction.copyFrom(this.ray.direction);
    return direction.lengthSquared() > 1e-6;
  }

  /** 把 XR 相机接到玩家 rig 上，并清掉从桌面相机复制来的局部世界位姿。 */
  private attachXrCamera(camera: WebXRCamera): void {
    this.applyRigPose();
    camera.parent = this.rig;
    camera.position.set(0, 0, 0);
    if (!camera.rotationQuaternion) camera.rotationQuaternion = new Quaternion();
    camera.rotationQuaternion.copyFromFloats(0, 0, 0, 1);
    this.rigCamera = camera;
  }

  /** 退出 XR 时解除相机挂载并归零局部变换与坐姿抬升，避免下次进入残留位姿。 */
  private detachXrCamera(): void {
    this.seatedLift = 0;
    const cam = this.rigCamera ?? this.xrCamera;
    if (!cam) return;
    if (cam.parent === this.rig) cam.parent = null;
    cam.position.set(0, 0, 0);
    if (cam.rotationQuaternion) cam.rotationQuaternion.copyFromFloats(0, 0, 0, 1);
    this.rigCamera = null;
  }

  private applyRigPose(): void {
    this.rig.position.set(this.lastPlayerX, this.seatedLift, this.lastPlayerZ);
    if (!this.rig.rotationQuaternion) this.rig.rotationQuaternion = new Quaternion();
    Quaternion.RotationYawPitchRollToRef(this.lastPlayerYaw, 0, 0, this.rig.rotationQuaternion);
  }

  /**
   * 让 XR 玩家 rig 跟随核心玩家位置/朝向。
   * 只写 rig（世界 x/z + 仅 yaw；y 只承载坐姿模式抬升，默认 0），绝不逐帧写 XR 相机的
   * position/rotation：相机局部姿态必须留给 WebXRCamera 的 local-floor 每帧更新（真实眼高与头部旋转）。
   * 缓存位姿供 onInitialXRPoseSetObservable 回调使用（该回调触发时 inXrFlag 仍为 false）。
   */
  syncCamera(x: number, z: number, yaw: number): void {
    this.lastPlayerX = Number.isFinite(x) ? x : 0;
    this.lastPlayerZ = Number.isFinite(z) ? z : 0;
    this.lastPlayerYaw = Number.isFinite(yaw) ? yaw : 0;
    this.applyRigPose();
  }

  /** 手柄震动：仅在有 hapticActuators.pulse 或 vibrationActuator.playEffect 时生效；无能力静默跳过。 */
  pulse(hand: 'left' | 'right' | 'both', strength = 0.45, ms = 60): void {
    if (!this.inXrFlag) return;
    if (hand === 'left' || hand === 'both') this.pulseOne(this.leftController, strength, ms);
    if (hand === 'right' || hand === 'both') this.pulseOne(this.rightController, strength, ms);
  }

  private pulseOne(source: WebXRInputSource | null, strength: number, ms: number): void {
    if (!source) return;
    const raw: unknown = source.inputSource.gamepad;
    if (!raw || typeof raw !== 'object') return;
    const pad = raw as GamepadWithHaptics;
    const s = Math.max(0, Math.min(PULSE_MAX_STRENGTH, strength));
    const d = Math.max(1, Math.min(PULSE_MAX_MS, ms));
    const list: unknown[] = Array.isArray(pad.hapticActuators) ? pad.hapticActuators : pad.hapticActuators ? [pad.hapticActuators] : [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const fn = (item as { pulse?: unknown }).pulse;
      if (typeof fn === 'function') {
        try {
          (fn as (v: number, dur: number) => unknown).call(item, s, d);
          return;
        } catch {
          /* 静默跳过 */
        }
      }
    }
    const va = pad.vibrationActuator;
    if (va && typeof va === 'object') {
      const fn = (va as { playEffect?: unknown }).playEffect;
      if (typeof fn === 'function') {
        try {
          (fn as (type: string, params: { duration: number; strongMagnitude: number; weakMagnitude: number }) => unknown).call(va, 'dual-rumble', {
            duration: d,
            strongMagnitude: s,
            weakMagnitude: s,
          });
        } catch {
          /* 静默跳过 */
        }
      }
    }
  }

  /* ---------------------------- 输入轮询 ---------------------------- */

  /**
   * 每帧调用一次（XR 会话中任意 phase 都要轮询以维持边沿状态）。
   * 返回的 frame 对象在下次 poll 前有效，请立即消费。
   */
  poll(
    dt: number,
    phase: XrPhase,
    yaw: number,
    playerX: number,
    playerZ: number,
    teleportEnabled: boolean,
    seatedMode: boolean,
    isWalkable: (x: number, z: number, radius: number) => boolean,
  ): XrFrameInput {
    const f = this.frame;
    f.triggerHeld = false;
    f.triggerEdge = false;
    f.blockHeld = false;
    f.skillEdge = false;
    f.meleeSwingEdge = false;
    f.meleeSwingSpeed = 0;
    f.pauseEdge = false;
    f.snapDir = 0;
    f.moveX = 0;
    f.moveZ = 0;
    f.teleportActive = false;
    f.teleportValid = false;
    f.teleportRelease = false;
    if (!this.inXrFlag) {
      this.hideTeleport();
      this.seatedLift = 0;
      return f;
    }

    // 坐姿模式：按实时头高把 rig 平滑抬升到站姿眼高（1.6m，封顶 1.25m 防倒挂）。
    // 命中判定是 2D（x/z）不受影响，这里只纠正视觉高度——坐姿玩家的手/剑与敌人身体对齐。
    const headY = this.rigCamera ? this.rigCamera.position.y : 0;
    const targetLift =
      seatedMode && headY > 0.05 ? Math.min(1.25, Math.max(0, 1.6 - headY)) : 0;
    const diff = targetLift - this.seatedLift;
    if (Math.abs(diff) > 0.5) {
      this.seatedLift = targetLift;
    } else {
      this.seatedLift += diff * Math.min(1, Math.max(0, dt) * 6);
      if (Math.abs(targetLift - this.seatedLift) < 0.005) this.seatedLift = targetLift;
    }

    const step = dt > 0 ? dt : 0;
    if (this.snapCooldown > 0) this.snapCooldown = Math.max(0, this.snapCooldown - step);

    const rg = this.readGamepad(this.rightController);
    const lg = this.readGamepad(this.leftController);

    const trigger = rg ? buttonDown(rg, 0) : false;
    const squeeze = lg ? buttonDown(lg, 1) : false;
    const skill = (lg !== null && buttonDown(lg, 4)) || (rg !== null && buttonDown(rg, 4));
    const pause = (lg !== null && buttonDown(lg, 5)) || (rg !== null && buttonDown(rg, 5));

    f.triggerEdge = trigger && !this.prevTrigger;
    f.triggerHeld = trigger;
    f.blockHeld = squeeze;
    f.skillEdge = skill && !this.prevSkill;
    f.pauseEdge = pause && !this.prevPause;
    this.prevTrigger = trigger;
    this.prevSkill = skill;
    this.prevPause = pause;

    // 右手挥舞识别：直接采样 grip 相对 XR rig 的本地位置（grip.parent 即 rig），
    // 因此左摇杆平移/瞬转不会混入挥剑速度。只在战斗中采样，菜单/暂停/结算时清空历史。
    if (phase === 'combat') {
      const right = this.rightController;
      const grip = right ? (right.grip ?? right.pointer) : null;
      if (grip) {
        const pos = grip.position;
        const swing = this.swing.push(performance.now() / 1000, pos.x, pos.y, pos.z);
        f.meleeSwingEdge = swing.melee;
        f.meleeSwingSpeed = swing.melee ? swing.speed : 0;
      } else {
        this.swing.reset();
      }
    } else {
      this.swing.reset();
    }

    // 右摇杆左右 → 分段瞬转（边沿触发 + 回中重置 + 0.25s 冷却）
    const rsx = rg ? stickX(rg) : 0;
    if (Math.abs(rsx) < SNAP_RELEASE) this.snapLatched = false;
    if (!this.snapLatched && Math.abs(rsx) > SNAP_THRESHOLD && this.snapCooldown <= 0) {
      f.snapDir = rsx > 0 ? 1 : -1;
      this.snapLatched = true;
      this.snapCooldown = SNAP_COOLDOWN;
    }

    // 左手摇杆默认连续平面移动（前 / 后 / 左右横移），走核心的 moveX/moveZ（碰撞与速度由 core 处理）；
    // 战斗中按住右握持（button 1）再偏转左摇杆，切换为传送瞄准。右握持不占用攻击/格挡/技能键。
    const lsx = lg ? stickX(lg) : 0;
    const lsy = lg ? stickY(lg) : 0;
    const leftDeflection = Math.hypot(lsx, lsy);
    const canTeleport = teleportEnabled && phase === 'combat' && rg !== null && buttonDown(rg, 1);
    // 传送瞄准结束的那一帧若左摇杆仍偏转，锁住平移直到摇杆回中；否则刚传送落地会立刻继续走动。
    if (phase !== 'combat' || leftDeflection < XR_MOVE_DEADZONE) {
      this.teleportStickLatch = false;
    } else if (this.teleportHeld && !canTeleport) {
      this.teleportStickLatch = true;
    }
    if (phase === 'combat' && !canTeleport && !this.teleportStickLatch) {
      const move = stickToMove(lsx, lsy);
      f.moveX = move.moveX;
      f.moveZ = move.moveZ;
    }

    // 左手摇杆 + 右握持 → 传送瞄准（仅战斗中且设置开启）
    let active = false;
    let valid = false;
    let tx = playerX;
    let tz = playerZ;
    if (canTeleport && lg) {
      const deflection = Math.hypot(lsx, lsy);
      if (deflection > TELEPORT_THRESHOLD) {
        active = true;
        // 方向：左手控制器前向在 XZ 平面投影；太竖直时退回摇杆方向（按玩家朝向旋转）
        let dx = 0;
        let dz = 0;
        const left = this.leftController;
        if (left) {
          try {
            left.getWorldPointerRayToRef(this.ray, true);
            dx = this.ray.direction.x;
            dz = this.ray.direction.z;
          } catch {
            dx = 0;
            dz = 0;
          }
        }
        const len = Math.hypot(dx, dz);
        if (len < 0.12) {
          // 摇杆向上（y 为负）为前
          const fwd = -lsy;
          const right = lsx;
          dx = Math.sin(yaw) * fwd + Math.cos(yaw) * right;
          dz = Math.cos(yaw) * fwd - Math.sin(yaw) * right;
          const l2 = Math.hypot(dx, dz) || 1;
          dx /= l2;
          dz /= l2;
        } else {
          dx /= len;
          dz /= len;
        }
        const reach = Math.max(0.8, Math.min(1, (deflection - TELEPORT_THRESHOLD) / (1 - TELEPORT_THRESHOLD))) * TELEPORT_MAX_DISTANCE;
        // 从 0.5m 起每 0.4m 采样，遇阻即停：最远合法落点
        let bestD = 0;
        let bx = playerX;
        let bz = playerZ;
        for (let d = 0.5; d <= reach + 0.001; d += TELEPORT_STEP) {
          const cx = playerX + dx * d;
          const cz = playerZ + dz * d;
          if (!isWalkable(cx, cz, TELEPORT_RADIUS)) break;
          bestD = d;
          bx = cx;
          bz = cz;
        }
        valid = bestD >= 0.5;
        tx = bx;
        tz = bz;
      }
    }

    if (active) {
      this.teleportHeld = true;
      this.lastTpX = tx;
      this.lastTpZ = tz;
      this.lastTpValid = valid;
      f.teleportActive = true;
      f.teleportValid = valid;
      f.teleportX = tx;
      f.teleportZ = tz;
      this.showMarker(tx, tz, valid);
    } else {
      if (this.teleportHeld) {
        // 松开：把最后的瞄准结果交给 main 应用
        f.teleportRelease = true;
        f.teleportX = this.lastTpX;
        f.teleportZ = this.lastTpZ;
        f.teleportValid = this.lastTpValid;
        f.teleportActive = true;
      }
      this.teleportHeld = false;
      this.hideTeleport();
    }
    return f;
  }

  private showMarker(x: number, z: number, valid: boolean): void {
    this.marker.setEnabled(true);
    this.marker.position.set(x, 0.09, z);
    const s = 1.15 + 0.08 * Math.sin(performance.now() * 0.006);
    this.marker.scaling.set(s, 1, s);
    this.marker.material = valid ? this.okMat : this.badMat;
  }

  private hideTeleport(): void {
    if (this.marker.isEnabled()) this.marker.setEnabled(false);
  }

  private readGamepad(source: WebXRInputSource | null): GamepadLike | null {
    if (!source) return null;
    const g = source.inputSource.gamepad;
    if (!g || !g.buttons || !g.axes) return null;
    return g;
  }

  dispose(): void {
    this.hideTeleport();
    this.detachXrCamera();
    this.rig.dispose();
    this.marker.dispose();
    this.okMat.dispose();
    this.badMat.dispose();
    const exp = this.experience;
    this.experience = null;
    if (exp) {
      try {
        exp.dispose();
      } catch {
        /* 忽略清理异常 */
      }
    }
    document.body.classList.remove('xr-active');
    this.inXrFlag = false;
  }
}

function buttonDown(pad: GamepadLike, index: number): boolean {
  const b = pad.buttons[index];
  if (!b) return false;
  if (b.pressed === true) return true;
  return typeof b.value === 'number' && b.value > 0.5;
}

function stickX(pad: GamepadLike): number {
  const axis = pad.axes.length >= 4 ? 2 : 0;
  const raw = pad.axes[axis];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}

function stickY(pad: GamepadLike): number {
  const axis = pad.axes.length >= 4 ? 3 : 1;
  const raw = pad.axes[axis];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
}
