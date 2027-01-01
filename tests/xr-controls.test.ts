import { describe, expect, it } from 'vitest';
import { XR_MOVE_DEADZONE, stickToMove } from '../src/render/xrMath';

describe('VR 左摇杆平面移动映射', () => {
  it('上推为前、下拉为后、右推为右、左推为左（WebXR 摇杆 Y 向下为正）', () => {
    expect(stickToMove(0, -1)).toEqual({ moveX: 0, moveZ: 1 });
    expect(stickToMove(0, 1)).toEqual({ moveX: 0, moveZ: -1 });
    expect(stickToMove(1, 0)).toEqual({ moveX: 1, moveZ: 0 });
    expect(stickToMove(-1, 0)).toEqual({ moveX: -1, moveZ: 0 });
  });

  it('死区内不移动，避免手柄漂移导致角色滑动', () => {
    expect(stickToMove(0, 0)).toEqual({ moveX: 0, moveZ: 0 });
    expect(stickToMove(XR_MOVE_DEADZONE * 0.99, 0)).toEqual({ moveX: 0, moveZ: 0 });
    expect(stickToMove(-0.1, 0.1)).toEqual({ moveX: 0, moveZ: 0 });
  });

  it('死区外连续重映射：刚过死区时很小，推到边缘时归一为 1', () => {
    const justOutside = stickToMove(XR_MOVE_DEADZONE + 0.001, 0);
    expect(justOutside.moveX).toBeGreaterThan(0);
    expect(justOutside.moveX).toBeLessThan(0.01);
    expect(stickToMove(0.6, 0).moveX).toBeCloseTo((0.6 - 0.18) / 0.82, 6);
    expect(stickToMove(1, 0).moveX).toBeCloseTo(1, 6);
    // 衰减后仍保持原来的方向
    expect(stickToMove(-0.6, 0).moveX).toBeLessThan(0);
    expect(stickToMove(0, -0.6).moveZ).toBeGreaterThan(0);
  });

  it('斜向输出模长 ≤ 1，并保留 45° 左右/前后比例', () => {
    const diag = stickToMove(0.7, -0.7);
    expect(Math.hypot(diag.moveX, diag.moveZ)).toBeLessThanOrEqual(1);
    expect(diag.moveX).toBeCloseTo(diag.moveZ, 6);
    expect(diag.moveX).toBeGreaterThan(0);
  });

  it('非有限轴值按 0 处理，不产生 NaN', () => {
    expect(stickToMove(Number.NaN, 0)).toEqual({ moveX: 0, moveZ: 0 });
    expect(stickToMove(0, Number.POSITIVE_INFINITY)).toEqual({ moveX: 0, moveZ: 0 });
  });
});
