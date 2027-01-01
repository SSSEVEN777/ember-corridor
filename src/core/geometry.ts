/**
 * 平面 (x, z) 上的基础几何 / 碰撞工具。
 * 约定：
 *   - x 为右，z 为前；yaw = 0 时 forward = (0, 1)（+z）。
 *   - forward(yaw) = (sin(yaw), cos(yaw))；right(yaw) = (cos(yaw), -sin(yaw))。
 *   - yaw 增大表示朝 +x 方向（向右）旋转；角度规范化到 (-π, π]。
 * 所有距离判定均为圆心到圆心。
 */
import type { BladeContact, Obstacle } from './types';

export const TAU = Math.PI * 2;
export const DEG2RAD = Math.PI / 180;

export interface Point2 {
  x: number;
  z: number;
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

/** 角度规范化到 (-π, π]；非有限值返回 0；不产生 -0。 */
export function normalizeAngle(angle: number): number {
  if (!Number.isFinite(angle)) return 0;
  let r = angle % TAU;
  if (r > Math.PI) r -= TAU;
  else if (r <= -Math.PI) r += TAU;
  return r === 0 ? 0 : r;
}

/** 两点距离。 */
export function distance(x1: number, z1: number, x2: number, z2: number): number {
  return Math.hypot(x2 - x1, z2 - z1);
}

/** 从 from 指向 to 的 yaw（与 forward = (sin, cos) 互逆）。 */
export function yawFromTo(fromX: number, fromZ: number, toX: number, toZ: number): number {
  return Math.atan2(toX - fromX, toZ - fromZ);
}

/** 朝向 yaw 的 forward 向量 x 分量。 */
export function forwardX(yaw: number): number {
  return Math.sin(yaw);
}

/** 朝向 yaw 的 forward 向量 z 分量。 */
export function forwardZ(yaw: number): number {
  return Math.cos(yaw);
}

/**
 * 把向量 (x, z) 旋转 angle 弧度（等价于 yaw 增加 angle）。
 * 验证：forward (0,1) 旋转 +π/2 得 (1,0)。
 */
export function rotateVector(x: number, z: number, angle: number): Point2 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return { x: x * c + z * s, z: -x * s + z * c };
}

/** 点到线段的最短距离平方（线段端点顺序无关）。 */
function pointSegmentDistanceSq(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  if (lenSq <= 1e-12) {
    const dx = px - ax;
    const dz = pz - az;
    return dx * dx + dz * dz;
  }
  let t = ((px - ax) * abx + (pz - az) * abz) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const qx = ax + abx * t;
  const qz = az + abz * t;
  const dx = px - qx;
  const dz = pz - qz;
  return dx * dx + dz * dz;
}

/** 点的有向面积符号（>0 / <0 分居有向边两侧；~0 共线）。 */
function edgeSide(ax: number, az: number, bx: number, bz: number, px: number, pz: number): number {
  return (bx - ax) * (pz - az) - (bz - az) * (px - ax);
}

/** 点是否在三角形内（含边界；允许退化三角形）。 */
function pointInTriangle(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): boolean {
  const ab = edgeSide(ax, az, bx, bz, px, pz);
  const bc = edgeSide(bx, bz, cx, cz, px, pz);
  const ca = edgeSide(cx, cz, ax, az, px, pz);
  const hasNegative = ab < -1e-9 || bc < -1e-9 || ca < -1e-9;
  const hasPositive = ab > 1e-9 || bc > 1e-9 || ca > 1e-9;
  return !(hasNegative && hasPositive);
}

function isFiniteContact(contact: BladeContact): boolean {
  return (
    Number.isFinite(contact.baseX) &&
    Number.isFinite(contact.baseZ) &&
    Number.isFinite(contact.tipX) &&
    Number.isFinite(contact.tipZ)
  );
}

/**
 * 剑刃扫掠是否与敌人的圆形受击体相交（全部在 x/z 平面）。
 *
 * 每个样本的剑身是一条线段；相邻两个样本之间，剑根/剑尖的位移与两条剑身围成
 * 一个四边形，等价于剑身在两个采样点间连续运动扫过的区域。因此快速挥砍即使
 * 没有一帧“停留”在敌人身上，也会与四边形相交。非有限样本会被跳过且断开前后桥接。
 * 纯几何判定，不修改入参。
 */
export function bladeSweepHitsCircle(
  sweep: readonly BladeContact[],
  cx: number,
  cz: number,
  radius: number,
): boolean {
  if (!Number.isFinite(cx) || !Number.isFinite(cz) || !Number.isFinite(radius)) return false;
  if (sweep.length === 0) return false;
  const r = Math.max(0, radius);
  const rSq = r * r + 1e-9;
  let hasPrev = false;
  let prevBaseX = 0;
  let prevBaseZ = 0;
  let prevTipX = 0;
  let prevTipZ = 0;
  for (let i = 0; i < sweep.length; i++) {
    const sample = sweep[i] as BladeContact | undefined;
    if (!sample || !isFiniteContact(sample)) {
      hasPrev = false;
      continue;
    }
    const baseX = sample.baseX;
    const baseZ = sample.baseZ;
    const tipX = sample.tipX;
    const tipZ = sample.tipZ;
    if (pointSegmentDistanceSq(cx, cz, baseX, baseZ, tipX, tipZ) <= rSq) return true;
    if (hasPrev) {
      // 剑根 / 剑尖在两帧之间的运动边。
      if (pointSegmentDistanceSq(cx, cz, prevBaseX, prevBaseZ, baseX, baseZ) <= rSq) return true;
      if (pointSegmentDistanceSq(cx, cz, prevTipX, prevTipZ, tipX, tipZ) <= rSq) return true;
      // 圆心落在扫掠四边形内部（不与边界相交，但整个受击体已被剑身扫过）。
      if (
        pointInTriangle(cx, cz, prevBaseX, prevBaseZ, baseX, baseZ, tipX, tipZ) ||
        pointInTriangle(cx, cz, prevBaseX, prevBaseZ, tipX, tipZ, prevTipX, prevTipZ)
      ) {
        return true;
      }
    }
    prevBaseX = baseX;
    prevBaseZ = baseZ;
    prevTipX = tipX;
    prevTipZ = tipZ;
    hasPrev = true;
  }
  return false;
}

/** 半径为 radius 的圆是否完全位于以原点为中心、边长 2*halfSize 的方形场地内（含边界）。 */
export function isInsideArena(x: number, z: number, radius: number, halfSize: number): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(radius) || !Number.isFinite(halfSize)) {
    return false;
  }
  const r = Math.max(0, radius);
  const limit = halfSize - r;
  if (limit < 0) return false;
  return x >= -limit - 1e-9 && x <= limit + 1e-9 && z >= -limit - 1e-9 && z <= limit + 1e-9;
}

/** 半径为 radius 的圆是否与任一圆形障碍重叠（相切不算重叠）。 */
export function hitsObstacle(x: number, z: number, radius: number, obstacles: readonly Obstacle[]): boolean {
  const r = Math.max(0, radius);
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i] as Obstacle;
    const dx = x - o.x;
    const dz = z - o.z;
    const min = r + o.r;
    if (dx * dx + dz * dz < min * min - 1e-9) return true;
  }
  return false;
}

/** 场地边界 + 障碍检查（不检查敌人）。 */
export function isWalkableInArena(
  x: number,
  z: number,
  radius: number,
  obstacles: readonly Obstacle[],
  halfSize: number,
): boolean {
  if (!Number.isFinite(x) || !Number.isFinite(z) || !Number.isFinite(radius)) return false;
  if (!isInsideArena(x, z, radius, halfSize)) return false;
  return !hitsObstacle(x, z, radius, obstacles);
}

/**
 * 把半径为 radius 的圆从障碍和边界中推出，返回合法位置（不修改入参）。
 * 用于移动后的位置修正；圆心与障碍圆心重合时沿 +x 推出。
 */
export function resolveCirclePosition(
  x: number,
  z: number,
  radius: number,
  obstacles: readonly Obstacle[],
  halfSize: number,
): Point2 {
  const r = Number.isFinite(radius) && radius > 0 ? radius : 0;
  let px = Number.isFinite(x) ? x : 0;
  let pz = Number.isFinite(z) ? z : 0;
  const limit = Math.max(0, halfSize - r);
  for (let iter = 0; iter < 3; iter++) {
    px = clamp(px, -limit, limit);
    pz = clamp(pz, -limit, limit);
    let touched = false;
    for (let i = 0; i < obstacles.length; i++) {
      const o = obstacles[i] as Obstacle;
      const dx = px - o.x;
      const dz = pz - o.z;
      const min = r + o.r;
      const d2 = dx * dx + dz * dz;
      if (d2 < min * min) {
        const d = Math.sqrt(d2);
        if (d > 1e-6) {
          const k = min / d;
          px = o.x + dx * k;
          pz = o.z + dz * k;
        } else {
          px = o.x + min;
          pz = o.z;
        }
        touched = true;
      }
    }
    if (!touched) break;
  }
  px = clamp(px, -limit, limit);
  pz = clamp(pz, -limit, limit);
  return { x: px, z: pz };
}
