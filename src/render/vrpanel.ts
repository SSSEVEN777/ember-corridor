/**
 * VR 世界锚定轻量面板：DynamicTexture + 双面 Plane，挂在 rig 前方（随 yaw 不随头部 pitch）。
 * 仅 XR 会话中可见；桌面隐藏。重绘按状态签名 + ≤5Hz 节流。
 * 奖励卡：右手射线与面板平面求交 → 命中卡牌矩形 → 扳机选择。
 */
import { DynamicTexture } from '@babylonjs/core/Materials/Textures/dynamicTexture';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { Matrix, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { CreatePlane } from '@babylonjs/core/Meshes/Builders/planeBuilder';
import type { Scene } from '@babylonjs/core/scene';
import type { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import type { Rarity } from '../core/types';
import type { XrPhase } from './xr';

const TEX_W = 1024;
const TEX_H = 512;
const PANEL_W = 2.3;
const PANEL_H = 1.15;
const REDRAW_INTERVAL_MS = 200;

const C = {
  charcoal: '#14161A',
  panel: 'rgba(17,19,23,0.88)',
  panelSolid: 'rgba(20,22,26,0.94)',
  darkRed: '#7A1E1E',
  darkRedDim: '#4A1212',
  amber: '#FFB347',
  amberHot: '#FFD9A0',
  frost: '#7FD8FF',
  warmWhite: '#F2E6D8',
  muted: '#B9AE9F',
  common: '#FFB347',
  rare: '#7FD8FF',
  epic: '#FFE9A8',
};
const FONT_SANS = '"Noto Sans SC", "Microsoft YaHei", "PingFang SC", sans-serif';

export interface VrRewardCard {
  readonly id: string;
  readonly name: string;
  readonly archetypeName: string;
  readonly rarity: Rarity;
  readonly rarityLabel: string;
  readonly description: string;
  readonly stacks: number;
  readonly nextStacks: number;
  readonly maxStacks: number;
}

export interface VrPanelModel {
  readonly phase: XrPhase;
  readonly hp: number;
  readonly maxHp: number;
  readonly roomIndex: number;
  readonly roomName: string;
  readonly totalRooms: number;
  readonly enemies: number;
  readonly boss: { readonly name: string; readonly hp: number; readonly maxHp: number } | null;
  readonly score: number;
  /** 剑气能量 0..max；可选，用于 VR 面板底部提示。 */
  readonly swordQiEnergy?: number;
  readonly swordQiEnergyMax?: number;
  /** 终结技充能：蓄满后下一次攻击自动释放烈焰回旋斩。 */
  readonly finisher?: { readonly charge: number; readonly max: number; readonly ready: boolean };
  /** 当前连击数（≥2 显示）与档位文案。 */
  readonly combo?: { readonly count: number; readonly label: string };
  /** 短暂的多杀 / 升档播报文案。 */
  readonly killBanner?: string;
  readonly cards: readonly VrRewardCard[];
  readonly elapsed: number;
  readonly kills: number;
  readonly embers: number;
  readonly roomsCleared: number;
  readonly seed: number;
  readonly result: 'victory' | 'defeat' | null;
  readonly paused: boolean;
}

interface CardRect {
  u0: number;
  u1: number;
  v0: number;
  v1: number;
  index: number;
}

function rarityColor(r: Rarity): string {
  return r === 'epic' ? C.epic : r === 'rare' ? C.rare : C.common;
}

function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

/** 按像素宽度折行（中文逐字、英文按词粗略切分）。 */
function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const ch of text) {
    if (ch === '\n') {
      lines.push(cur);
      cur = '';
      continue;
    }
    const test = cur + ch;
    if (ctx.measureText(test).width > maxWidth && cur.length > 0) {
      lines.push(cur);
      cur = ch;
    } else {
      cur = test;
    }
  }
  if (cur.length > 0) lines.push(cur);
  return lines;
}

export class VrPanel {
  readonly mesh: Mesh;
  private readonly texture: DynamicTexture;
  private readonly mat: StandardMaterial;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly cards: CardRect[] = [];
  private readonly inverse = new Matrix();
  private readonly localOrigin = new Vector3();
  private readonly localDir = new Vector3();
  private readonly localHit = new Vector3();

  private lastDraw = -1e9;
  private lastSig = '';
  private hoverIndex = -1;
  private visible = false;
  private readonly texSize = { width: TEX_W, height: TEX_H };
  private readonly cardDisplay: VrRewardCard[] = [];

  constructor(scene: Scene, rig: TransformNode) {
    this.texture = new DynamicTexture('vr-panel-texture', this.texSize, scene, false);
    this.texture.hasAlpha = true;
    this.ctx = this.texture.getContext() as unknown as CanvasRenderingContext2D;
    this.mat = new StandardMaterial('vr-panel-mat', scene);
    this.mat.disableLighting = true;
    this.mat.diffuseColor = Color3.Black();
    this.mat.emissiveColor = Color3.White();
    this.mat.specularColor = Color3.Black();
    this.mat.diffuseTexture = this.texture;
    this.mat.emissiveTexture = this.texture;
    this.mat.useAlphaFromDiffuseTexture = true;
    this.mat.backFaceCulling = false;
    this.mat.disableDepthWrite = true;

    // 面板是双面网格，朝向玩家的是原始 UV 面；不要用 backUVs 翻转它，否则玩家一侧会左右镜像。
    this.mesh = CreatePlane(
      'vr-panel',
      {
        width: PANEL_W,
        height: PANEL_H,
        sideOrientation: Mesh.DOUBLESIDE,
      },
      scene,
    );
    this.mesh.material = this.mat;
    this.mesh.parent = rig;
    this.mesh.position.set(0, 1.55, 2.35);
    this.mesh.isPickable = false;
    this.mesh.setEnabled(false);
    this.mesh.alwaysSelectAsActiveMesh = true;
  }

  private get ctx2d(): CanvasRenderingContext2D {
    return this.ctx;
  }

  setVisible(v: boolean): void {
    if (this.visible === v) return;
    this.visible = v;
    this.mesh.setEnabled(v);
    if (v) this.lastSig = '';
  }

  /** 状态驱动重绘：签名变化且距上次重绘 ≥200ms 时才真正画。 */
  update(model: VrPanelModel, nowMs: number, force = false): void {
    if (!this.visible) return;
    const sig = this.signature(model);
    if (!force && (sig === this.lastSig || nowMs - this.lastDraw < REDRAW_INTERVAL_MS)) return;
    this.lastDraw = nowMs;
    this.lastSig = sig;
    this.draw(model);
    // 关键：Y 轴必须翻转（true），画布顶行才会落在贴图 v=1、与平面顶边对齐；
    // 之前传 false 会让整块菜单上下颠倒（看起来像镜像）。
    this.texture.update(true);
  }

  private signature(m: VrPanelModel): string {
    if (m.phase === 'reward') {
      let cards = '';
      for (const c of m.cards) cards += `${c.id}:${c.stacks},`;
      return `r:${cards}:${this.hoverIndex}`;
    }
    if (m.phase === 'combat') {
      const boss = m.boss ? `${Math.ceil(m.boss.hp)}/${m.boss.maxHp}` : '-';
      const qi =
        m.swordQiEnergy !== undefined && m.swordQiEnergyMax
          ? Math.round((m.swordQiEnergy / m.swordQiEnergyMax) * 20) / 20
          : '-';
      const fin = m.finisher ? `${m.finisher.charge}/${m.finisher.ready ? 'R' : ''}` : '-';
      const combo = m.combo && m.combo.count >= 2 ? `${m.combo.count}:${m.combo.label}` : '-';
      return `c:${Math.ceil(m.hp)}/${m.maxHp}:${m.roomIndex}:${m.enemies}:${boss}:${m.score}:${qi}:${fin}:${combo}:${m.killBanner ?? ''}`;
    }
    if (m.phase === 'victory' || m.phase === 'defeat') {
      return `${m.phase}:${m.result}:${Math.floor(m.elapsed)}:${m.kills}:${m.embers}:${m.roomsCleared}:${m.seed}`;
    }
    return `${m.phase}:${m.paused ? 1 : 0}`;
  }

  /* ---------------------------- 绘制 ---------------------------- */

  private draw(m: VrPanelModel): void {
    const ctx = this.ctx2d;
    ctx.clearRect(0, 0, TEX_W, TEX_H);
    this.cards.length = 0;
    this.cardDisplay.length = 0;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    if (m.phase === 'combat') {
      this.drawCombat(ctx, m);
      return;
    }
    // 其余状态：居中卡片（全画布圆角底）
    roundRect(ctx, 10, 10, TEX_W - 20, TEX_H - 20, 28);
    ctx.fillStyle = C.panelSolid;
    ctx.fill();
    ctx.lineWidth = 4;
    ctx.strokeStyle = C.darkRed;
    ctx.stroke();

    switch (m.phase) {
      case 'lobby':
        this.drawLobby(ctx);
        break;
      case 'paused':
        this.drawPaused(ctx);
        break;
      case 'reward':
        this.drawReward(ctx, m);
        break;
      case 'victory':
      case 'defeat':
        this.drawResult(ctx, m);
        break;
      default:
        this.drawLobby(ctx);
        break;
    }
  }

  private font(size: number, weight: string, family = FONT_SANS): void {
    this.ctx.font = `${weight} ${size}px ${family}`;
  }

  private drawLobby(ctx: CanvasRenderingContext2D): void {
    ctx.textAlign = 'center';
    this.font(92, '700', 'Georgia, "Songti SC", serif');
    ctx.fillStyle = C.amber;
    ctx.fillText('余烬回廊', TEX_W / 2, 168);
    this.font(26, '600');
    ctx.fillStyle = C.frost;
    ctx.fillText('E M B E R   C O R R I D O R', TEX_W / 2, 244);
    this.font(30, '500');
    ctx.fillStyle = C.warmWhite;
    ctx.fillText('熔炉已熄，唯余烬未冷。穿过六间试炼厅，击败熔炉典狱长。', TEX_W / 2, 310);
    roundRect(ctx, TEX_W / 2 - 250, 372, 500, 78, 18);
    ctx.fillStyle = '#3A1A0E';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = C.amber;
    ctx.stroke();
    this.font(34, '700');
    ctx.fillStyle = C.amberHot;
    ctx.fillText('右手扳机：开始试炼', TEX_W / 2, 412);
    this.font(22, '400');
    ctx.fillStyle = C.muted;
    ctx.fillText('右手挥舞攻击 / 扳机立即放 X 型双剑气 · 左握持格挡 · A/X 冲刺', TEX_W / 2, 464);
    ctx.fillText('左摇杆平移 · 右握持+左摇杆传送 · 面板射线指卡牌+扳机确认', TEX_W / 2, 494);
    ctx.textAlign = 'left';
  }

  private drawPaused(ctx: CanvasRenderingContext2D): void {
    ctx.textAlign = 'center';
    this.font(96, '700', 'Georgia, "Songti SC", serif');
    ctx.fillStyle = C.amber;
    ctx.fillText('已暂停', TEX_W / 2, 180);
    this.font(26, '600');
    ctx.fillStyle = C.frost;
    ctx.fillText('P A U S E D', TEX_W / 2, 250);
    this.font(34, '700');
    ctx.fillStyle = C.warmWhite;
    ctx.fillText('右手扳机 / B 键：继续', TEX_W / 2, 346);
    this.font(22, '400');
    ctx.fillStyle = C.muted;
    ctx.fillText('摘下头显将自动暂停；可在大厅屏幕中放弃本局或调整设置。', TEX_W / 2, 420);
    ctx.textAlign = 'left';
  }

  private drawReward(ctx: CanvasRenderingContext2D, m: VrPanelModel): void {
    ctx.textAlign = 'center';
    this.font(46, '700', 'Georgia, "Songti SC", serif');
    ctx.fillStyle = C.amber;
    ctx.fillText('选择余烬祝福', TEX_W / 2, 52);

    const cardW = 300;
    const cardH = 360;
    const gap = 15;
    const startX = (TEX_W - (cardW * 3 + gap * 2)) / 2;
    const topY = 88;
    for (let i = 0; i < 3; i++) {
      const x = startX + i * (cardW + gap);
      const card = m.cards[i];
      if (!card) continue;
      this.drawCard(ctx, card, x, topY, cardW, cardH, i === this.hoverIndex, i);
    }
    this.font(22, '500');
    ctx.fillStyle = C.muted;
    ctx.textAlign = 'center';
    ctx.fillText('右手射线指向一张卡牌，扣动扳机确认', TEX_W / 2, 484);
    ctx.textAlign = 'left';
  }

  private drawCard(
    ctx: CanvasRenderingContext2D,
    card: VrRewardCard,
    x: number,
    y: number,
    w: number,
    h: number,
    hovered: boolean,
    index: number,
  ): void {
    const accent = rarityColor(card.rarity);
    roundRect(ctx, x, y, w, h, 18);
    ctx.fillStyle = hovered ? '#2A2019' : '#191B20';
    ctx.fill();
    ctx.lineWidth = hovered ? 6 : 3;
    ctx.strokeStyle = accent;
    ctx.stroke();
    // 顶部稀有度条
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.9;
    roundRect(ctx, x + 18, y + 16, w - 36, 6, 3);
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.textAlign = 'left';
    // 名字
    ctx.fillStyle = C.warmWhite;
    this.font(32, '700');
    ctx.fillText(card.name, x + 20, y + 54, w - 40);
    // 流派 · 稀有度
    this.font(20, '600');
    ctx.fillStyle = accent;
    ctx.fillText(`${card.archetypeName} · ${card.rarityLabel}`, x + 20, y + 92, w - 40);
    // 层数
    this.font(22, '700');
    ctx.fillStyle = C.frost;
    ctx.fillText(`Lv.${card.stacks} → Lv.${card.nextStacks}`, x + 20, y + 130, w - 40);
    ctx.fillStyle = C.muted;
    this.font(17, '400');
    ctx.fillText(`上限 ${card.maxStacks} 层`, x + 20, y + 158, w - 40);
    // 分隔线
    ctx.strokeStyle = 'rgba(122,30,30,0.85)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(x + 20, y + 178);
    ctx.lineTo(x + w - 20, y + 178);
    ctx.stroke();
    // 描述
    this.font(21, '400');
    ctx.fillStyle = C.warmWhite;
    const lines = wrapLines(ctx, card.description, w - 40).slice(0, 6);
    for (let li = 0; li < lines.length; li++) {
      ctx.fillText(lines[li] as string, x + 20, y + 206 + li * 27, w - 40);
    }
    // 底部序号
    ctx.textAlign = 'center';
    this.font(22, '700');
    ctx.fillStyle = accent;
    ctx.fillText(`${index + 1}`, x + w / 2, y + h - 22);
    ctx.textAlign = 'left';

    this.cards.push({
      u0: x / TEX_W,
      u1: (x + w) / TEX_W,
      v0: 1 - (y + h) / TEX_H,
      v1: 1 - y / TEX_H,
      index,
    });
    this.cardDisplay[index] = card;
  }

  private drawCombat(ctx: CanvasRenderingContext2D, m: VrPanelModel): void {
    // 只在画布顶部 110px 画一条窄带，其余透明，不遮挡视野中央
    const bandH = 108;
    ctx.fillStyle = 'rgba(16,18,22,0.72)';
    roundRect(ctx, 0, 0, TEX_W, bandH, 0);
    ctx.fill();
    ctx.fillStyle = C.darkRed;
    ctx.fillRect(0, bandH - 3, TEX_W, 3);

    // HP
    const hpRatio = m.maxHp > 0 ? Math.max(0, Math.min(1, m.hp / m.maxHp)) : 0;
    const barX = 26;
    const barY = 22;
    const barW = 270;
    const barH = 26;
    ctx.fillStyle = '#2B1416';
    roundRect(ctx, barX, barY, barW, barH, 8);
    ctx.fill();
    ctx.fillStyle = hpRatio > 0.3 ? C.amber : '#D9563B';
    roundRect(ctx, barX, barY, Math.max(6, barW * hpRatio), barH, 8);
    ctx.fill();
    this.font(24, '700');
    ctx.fillStyle = C.warmWhite;
    ctx.fillText(`${Math.ceil(m.hp)} / ${Math.ceil(m.maxHp)}`, barX + barW + 16, barY + barH / 2 + 1);

    // 终结技充能条（HP 条下方）
    if (m.finisher) {
      const fy = 62;
      const fh = 12;
      const ratio = m.finisher.max > 0 ? Math.max(0, Math.min(1, m.finisher.charge / m.finisher.max)) : 0;
      ctx.fillStyle = '#2B1416';
      roundRect(ctx, barX, fy, barW, fh, 5);
      ctx.fill();
      ctx.fillStyle = m.finisher.ready ? C.amberHot : '#D9563B';
      roundRect(ctx, barX, fy, Math.max(4, barW * ratio), fh, 5);
      ctx.fill();
      this.font(18, '700');
      ctx.fillStyle = m.finisher.ready ? C.amberHot : C.muted;
      ctx.fillText(m.finisher.ready ? '终结技 就绪！下一刀' : `终结技 ${m.finisher.charge}/${m.finisher.max}`, barX + barW + 12, fy + fh, 180);
    }

    // 房间 & 敌人
    this.font(26, '700');
    ctx.fillStyle = C.frost;
    const roomLabel = `第 ${m.roomIndex + 1} / ${m.totalRooms} 层 · ${m.roomName}`;
    ctx.fillText(roomLabel, 470, 34, 330);
    this.font(22, '600');
    ctx.fillStyle = C.warmWhite;
    ctx.fillText(`敌人 ${m.enemies}   余烬 ${m.embers}`, 470, 70, 330);

    // Boss 血条
    if (m.boss) {
      const bx = 800;
      const bw = 200;
      const ratio = m.boss.maxHp > 0 ? Math.max(0, Math.min(1, m.boss.hp / m.boss.maxHp)) : 0;
      this.font(20, '700');
      ctx.fillStyle = C.amberHot;
      ctx.fillText(m.boss.name, bx, 22, bw);
      ctx.fillStyle = '#2B1416';
      roundRect(ctx, bx, 42, bw, 16, 6);
      ctx.fill();
      ctx.fillStyle = '#FF7A3C';
      roundRect(ctx, bx, 42, Math.max(4, bw * ratio), 16, 6);
      ctx.fill();
    }
    // 底部 tiny score
    this.font(18, '500');
    ctx.fillStyle = C.muted;
    ctx.fillText(`SCORE ${m.score}`, 470, 98, 200);
    if (m.swordQiEnergy !== undefined && m.swordQiEnergyMax) {
      const ready = m.swordQiEnergy >= m.swordQiEnergyMax;
      const pct = Math.round((m.swordQiEnergy / m.swordQiEnergyMax) * 100);
      ctx.fillStyle = ready ? C.amberHot : C.muted;
      ctx.fillText(ready ? '剑气 就绪（按扳机释放）' : `剑气 ${pct}%`, 660, 98, 330);
    }
    if (m.combo && m.combo.count >= 2) {
      this.font(30, '800');
      ctx.fillStyle = C.amberHot;
      ctx.fillText(`${m.combo.count} ${m.combo.label || '连击'}`, 30, 98, 180);
    }
    if (m.killBanner) {
      this.font(40, '800', 'Georgia, "Songti SC", serif');
      ctx.textAlign = 'center';
      ctx.fillStyle = C.warmWhite;
      ctx.fillText(m.killBanner, TEX_W / 2, 142, 400);
      ctx.textAlign = 'left';
    }
  }

  private drawResult(ctx: CanvasRenderingContext2D, m: VrPanelModel): void {
    const win = m.result === 'victory' || m.phase === 'victory';
    ctx.textAlign = 'center';
    this.font(96, '700', 'Georgia, "Songti SC", serif');
    ctx.fillStyle = win ? C.amber : '#E0553C';
    ctx.fillText(win ? '胜利' : '失败', TEX_W / 2, 112);
    this.font(26, '600');
    ctx.fillStyle = C.frost;
    ctx.fillText(win ? 'V I C T O R Y — 熔炉典狱长已被击败' : 'D E F E A T — 余烬熄灭了', TEX_W / 2, 176);

    const rows: [string, string][] = [
      ['用时', fmtTime(m.elapsed)],
      ['到达层数', `${Math.min(m.totalRooms, m.roomsCleared + (win ? 1 : 1))} / ${m.totalRooms}`],
      ['击杀', `${m.kills}`],
      ['余烬得分', `${m.embers}`],
      ['种子', `${m.seed >>> 0}`],
    ];
    ctx.textAlign = 'left';
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] as [string, string];
      const y = 232 + i * 38;
      this.font(26, '500');
      ctx.fillStyle = C.muted;
      ctx.fillText(row[0], 230, y);
      this.font(28, '700');
      ctx.fillStyle = C.warmWhite;
      ctx.fillText(row[1], 440, y);
    }
    ctx.textAlign = 'center';
    roundRect(ctx, TEX_W / 2 - 260, 430, 520, 60, 16);
    ctx.fillStyle = '#3A1A0E';
    ctx.fill();
    ctx.lineWidth = 3;
    ctx.strokeStyle = C.amber;
    ctx.stroke();
    this.font(30, '700');
    ctx.fillStyle = C.amberHot;
    ctx.fillText('右手扳机：再次挑战', TEX_W / 2, 461);
    ctx.textAlign = 'left';
  }

  /* ---------------------------- 射线拾取 ---------------------------- */

  /** 右手射线与面板平面求交；命中奖励卡返回其序号（0/1/2），否则 -1。 */
  pickCard(origin: Vector3, direction: Vector3): number {
    if (!this.visible || this.cards.length === 0) return -1;
    if (!this.mesh.isEnabled()) return -1;
    this.mesh.computeWorldMatrix(true);
    const world = this.mesh.getWorldMatrix();
    world.invertToRef(this.inverse);
    Vector3.TransformCoordinatesToRef(origin, this.inverse, this.localOrigin);
    Vector3.TransformNormalToRef(direction, this.inverse, this.localDir);
    if (Math.abs(this.localDir.z) < 1e-5) return -1;
    const t = -this.localOrigin.z / this.localDir.z;
    if (t <= 0 || t > 12) return -1;
    this.localHit.set(
      this.localOrigin.x + this.localDir.x * t,
      this.localOrigin.y + this.localDir.y * t,
      0,
    );
    // 玩家在 -Z 一侧看的是原始 UV 面：局部 X 左→右直接对应画布 U 0→1。
    const u = this.localHit.x / PANEL_W + 0.5;
    const v = this.localHit.y / PANEL_H + 0.5;
    if (u < 0 || u > 1 || v < 0 || v > 1) return -1;
    for (const r of this.cards) {
      if (u >= r.u0 && u <= r.u1 && v >= r.v0 && v <= r.v1) return r.index;
    }
    return -1;
  }

  /** 射线命中的卡牌是否变化（用于 hover 高亮重绘）。 */
  setHover(index: number, nowMs: number, model: VrPanelModel): void {
    if (this.hoverIndex === index) return;
    this.hoverIndex = index;
    if (index >= 0) this.update(model, nowMs, true);
  }

  getHover(): number {
    return this.hoverIndex;
  }

  dispose(): void {
    this.mesh.dispose();
    this.mat.dispose();
    this.texture.dispose();
  }
}
