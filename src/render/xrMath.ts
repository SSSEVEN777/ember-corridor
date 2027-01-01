/**
 * WebXR 左摇杆移动映射的纯函数（不依赖 Babylon 或浏览器，可直接单测）。
 */

export interface XrStickMove {
  /** 相对角色朝向的横移：右为正 */
  moveX: number;
  /** 相对角色朝向的前后：前为正 */
  moveZ: number;
}

/** 左摇杆死区：避免手柄漂移导致角色缓慢滑动。 */
export const XR_MOVE_DEADZONE = 0.18;

/**
 * 左手摇杆轴（x 向右为正、y 向下为正，符合 WebXR Gamepad 约定）→ 核心移动轴。
 * 死区外做线性重映射，斜向保持模长 ≤ 1（核心会再次归一化）。
 */
export function stickToMove(x: number, y: number, deadzone = XR_MOVE_DEADZONE): XrStickMove {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { moveX: 0, moveZ: 0 };
  const mag = Math.hypot(x, y);
  const dz = Math.max(0, Math.min(0.9, deadzone));
  if (mag <= dz) return { moveX: 0, moveZ: 0 };
  const scaled = Math.min(1, (mag - dz) / (1 - dz));
  const moveX = (x / mag) * scaled;
  const moveZ = (-y / mag) * scaled;
  return {
    moveX: moveX === 0 ? 0 : moveX,
    moveZ: moveZ === 0 ? 0 : moveZ,
  };
}
