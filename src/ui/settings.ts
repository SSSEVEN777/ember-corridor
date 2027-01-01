import type { SaveData, SaveSettings, SnapTurnDeg } from '../core/types';
import { clamp } from './dom';

/**
 * 渲染层自己的偏好（不属于核心 SaveData 的字段）。
 * 核心 save.ts 的 sanitizeSettings 只保留白名单字段，haptics / vrSafetyAcknowledged
 * 这类纯客户端偏好单独存一个 localStorage key，避免被核心校验剥掉。
 */
export interface RendererPrefs {
  haptics: boolean;
  vrSafetyAcknowledged: boolean;
}

export type AppSettings = SaveSettings & RendererPrefs;

export const RENDERER_PREFS_KEY = 'ember-corridor.renderer-prefs.v1';

const DEFAULT_PREFS: RendererPrefs = { haptics: false, vrSafetyAcknowledged: false };

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadRendererPrefs(storage: Storage | null = safeStorage()): RendererPrefs {
  if (!storage) return { ...DEFAULT_PREFS };
  try {
    const raw = storage.getItem(RENDERER_PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_PREFS };
    const rec = parsed as Record<string, unknown>;
    return {
      haptics: rec['haptics'] === true,
      vrSafetyAcknowledged: rec['vrSafetyAcknowledged'] === true,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function storeRendererPrefs(prefs: RendererPrefs, storage: Storage | null = safeStorage()): boolean {
  if (!storage) return false;
  try {
    storage.setItem(RENDERER_PREFS_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

export function composeSettings(save: SaveData, prefs: RendererPrefs): AppSettings {
  return { ...save.settings, haptics: prefs.haptics, vrSafetyAcknowledged: prefs.vrSafetyAcknowledged };
}

/* ---------- 设置控件的数值换算（纯函数，便于单测） ---------- */

export function sliderToVolume(value: number): number {
  return clamp(value / 100, 0, 1);
}

export function volumeToSlider(volume: number): number {
  return Math.round(clamp(volume, 0, 1) * 100);
}

export function sliderToSensitivity(value: number): number {
  return clamp(Math.round(value * 10) / 10, 0.4, 3.0);
}

export function parseSnapTurn(value: string): SnapTurnDeg {
  return value === '30' ? 30 : 45;
}

export function formatSensitivity(value: number): string {
  return `${value.toFixed(1)}×`;
}
