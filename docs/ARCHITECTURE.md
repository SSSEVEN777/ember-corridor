# 《余烬回廊》工程架构（按成品实现校准）

> **口径声明**：本文成文于项目前期，当前数值与接口以 [`docs/CORE_API.md`](CORE_API.md)、[`src/data/content.ts`](../src/data/content.ts) 与源码为准；**本文已按成品实现校正**（存档键、XR 映射、目录与 API 示例均以现有代码为准）。独立验收见 [`docs/acceptance/REPORT.md`](acceptance/REPORT.md)。

## 1. 技术栈与版本

| 项 | 版本 / 说明 |
|---|---|
| 语言 | TypeScript **7.1.2**，`strict` 严格模式；`pnpm typecheck` = `tsc --noEmit` |
| 构建 | Vite **8.4.6**；`pnpm dev`（0.0.0.0:5173）、`pnpm build`（tsc --noEmit && vite build） |
| 包管理 | pnpm **10.28.2** |
| 3D / XR | `@babylonjs/core` **9.40.0**（WebXR 使用 Babylon 的 XR 体验/helper 与控制器能力） |
| 测试 | Vitest **5.1.2**（`pnpm test` = `vitest run`） |
| Node | 验证环境 **Node 26**；`package.json` engines 为 `^22.12.0 || ^24.0.0 || >=26.0.0` |
| 目标 | PICO 4 PICO Browser 一体机（WebXR）；桌面浏览器键鼠平面预览 |

## 2. 分层与依赖方向

| 层 | 目录 | 职责 | 依赖约束 |
|---|---|---|---|
| 核心逻辑 | `src/core` | 种子 RNG、几何、类型、房间生成、RunEngine、存档 | **纯 TS**：不依赖 Babylon / DOM / localStorage（存储经 `StorageLike` 注入），可独立单测 |
| 数据配置 | `src/data` | 玩家/敌人/Boss 数值、12 词条、7 个房间模板 | 只导出常量与纯函数 |
| 渲染 | `src/render` | Babylon 场景、程序化模型、材质、特效、WebXR 输入、VR 面板 | 只读 `RunState`、消费事件；不回写规则 |
| 界面 | `src/ui` | 桌面 DOM HUD、标题/暂停/奖励/结算覆盖层、设置、性能面板 | 只读状态并回调 `main.ts` |
| 音频 | `src/audio` | WebAudio 程序化音效 | 消费核心事件，不参与判定 |
| 组合根 | `src/main.ts` | 创建并驱动 RunEngine，串联输入 → 核心 → 渲染/UI/音频/存档 | 唯一同时持有各层的入口 |

**核心原则**：桌面与 VR 共用**同一个 RunEngine**；规则只在 `update(dt, input)` 中推进；渲染与 UI 每帧单向同步 `engine.state`。VR 输入层仅产生输入与合法传送落点，不另写一套战斗规则。

## 3. 目录结构（实际文件）

```text
ember-corridor/
├─ index.html                 # Vite 入口页与界面骨架
├─ package.json / tsconfig.json / vite.config.ts
├─ src/
│  ├─ main.ts                 # 组合根：输入、主循环、XR 会话分发、HUD/存档
│  ├─ styles.css
│  ├─ audio/{audio.ts,index.ts}          # AudioManager 与 SOUND_NAMES
│  ├─ core/
│  │  ├─ rng.ts               # 可复现随机数
│  │  ├─ geometry.ts          # 距离、角度、圆与障碍碰撞、isWalkable 几何判定
│  │  ├─ types.ts             # InputState / RunState / SaveData 等
│  │  ├─ rooms.ts             # 种子化房间与障碍/出生点生成
│  │  ├─ run.ts               # RunEngine：战斗、奖励、敌人 AI、Boss、事件
│  │  ├─ save.ts              # 核心存档读写与校验、recordRun、updateSettings
│  │  └─ index.ts             # 核心统一出口
│  ├─ data/content.ts         # 全部数值与房间模板（权威数据）
│  ├─ render/
│  │  ├─ scene.ts             # Stage：场景、相机、对象池、同步、事件视觉
│  │  ├─ models.ts            # 程序化敌人/武器/场景网格
│  │  ├─ materials.ts         # 四色材质与共享资源
│  │  ├─ fx.ts                # 预警圈、爆炸、弹道、浮字等短命特效
│  │  ├─ xr.ts                # XrSession：会话、手柄、传送与瞬转
│  │  └─ vrpanel.ts           # VrPanel：VR 内状态/奖励面板与射线求交
│  └─ ui/
│     ├─ dom.ts               # DOM 查询与显示辅助
│     ├─ hud.ts               # 战斗 HUD 与性能面板
│     ├─ screens.ts           # Overlays：标题/暂停/奖励/结算/设置弹层
│     └─ settings.ts          # RendererPrefs 与 AppSettings 组合（独立存储键）
├─ tests/
│  ├─ core-engine.test.ts     # 种子、奖励、词条、战斗、Boss 阶段等
│  ├─ core-save.test.ts       # 存档校验、回退、记录
│  └─ smoke.test.ts           # 配置/内容/基础冒烟
├─ scripts/browser-acceptance.mjs  # Playwright/Chromium 桌面验收脚本
└─ docs/
   ├─ CORE_API.md             # 核心接口与数值权威文档
   ├─ GAME_DESIGN.md / ARCHITECTURE.md
   ├─ PICO_CHECKLIST.md       # PICO 4 真机待执行清单
   └─ acceptance/{REPORT.md,browser-result.json,...}
```

## 4. 状态机与 RunEngine API

**阶段**：`phase: 'combat' | 'reward' | 'victory' | 'defeat'`；`roomIndex: 0..6`（0–5 普通房，6 Boss 房）。标题/大厅与暂停不是核心 phase，由 `main.ts` 的 UI 状态与暂停控制表达（暂停时停止调用 `update`）。

| 流转 | 触发与结果 |
|---|---|
| `combat` → `reward` | 当前房敌人全灭：发 `roomClear`，抽 3 个 `rewardOptions`（不重复、未满层）；战斗冻结 |
| `reward` → `combat` | `chooseUpgrade(i)` 成功：升级入账、`round2(maxHp×15%)` 回复、进入下一房、玩家回 `(0, 6, π)`，HP/升级保留 |
| `combat` → `victory` | 6 号房 Boss 死亡：发 `victory`，清空弹丸 |
| `combat` → `defeat` | 玩家 HP≤0：发 `defeat`，清空弹丸；胜利/失败每局只记一次存档 |

```ts
import { RunEngine } from './core';

const engine = new RunEngine(seed);          // 省略 seed 用随机种子；可注入 combatRng
engine.update(dt, input);                     // dt 被钳制到 [0, 0.05]；events 每次 update 开头清空
const s = engine.state;                       // readonly RunState
stage.consumeEvents(s.events);                // 必须在 update 之后、下一次 update 之前立即消费
if (s.phase === 'reward' && s.rewardOptions.length === 3) {
  const ok = engine.chooseUpgrade(0);         // 成功返回 true 并进入下一房；失败不改状态
}
engine.setYaw(engine.state.player.yaw + Math.PI / 4);  // 瞬转直接设定核心 yaw
const ok = engine.isWalkable(x, z, 0.35, false);       // 第 4 参 false：传送不把敌人算作障碍
```

| 成员 | 说明 |
|---|---|
| `state` | `phase、roomIndex、seed、player、enemies、projectiles、rewardOptions、upgrades、stats、events、effects` 等；详见 CORE_API §4 |
| `update(dt, input)` | 唯一战斗推进入口；非 `combat` 只更新输入边沿并返回，**reward 阶段不要靠 update 推进** |
| `chooseUpgrade(index)` | 仅在 `reward` 且参数合法时生效；内部重置输入边沿（换房后需松开再按）；不调用 `update` 也可读取它产生的事件 |
| `setYaw(rad)` | 直接设 yaw，用于鼠标绝对映射与 VR 分段瞬转 |
| `isWalkable(x, z, radius = 玩家半径, includeEnemies = false)` | 场地边界/圆柱/有效位置的几何判定；传送传 `radius=0.35、includeEnemies=false` |
| `getSnapshot()` | 返回状态快照（调试/验收用）；只读用途 |
| `debugKillAllEnemies() / debugSetPlayerHp(hp) / debugSkipToRoom(i) / debugSetInvincible(on)` | 仅 `?debug=1` 时由 main 挂载到 `window.__emberDebug`；**debug 击杀仍计入 stats**，不作为正常通关或平衡证据 |

- **events 与 effects**：`events` 为一次性语义事件（`attack / hit / crit / enemyDeath / nova / freeze / skill / playerHit / block / parry / enemyWindup / enemyShoot / bossPhase / roomClear / rewardChosen / heal / victory / defeat`），每次 `update` 开头清空（`chooseUpgrade` 追加的 `rewardChosen / heal` 保留到下一次 `update`）；`effects` 带 TTL 的短命表现数据（预警、爆炸、浮动数字等），由渲染层消费。音效、震动、镜头反馈都只订阅事件，不回写规则。
- **确定性**：同一 seed 与同一输入序列可复现房间、奖励与战斗随机结果；输入必须传“当前按住状态”，`block/skill` 由引擎内部识别上升沿。

## 5. 输入抽象 InputState

```ts
interface InputState {
  moveX: number; moveZ: number;   // 相对当前朝向：右/前为正；模长>1 时核心归一化
  turn: number;                   // yaw 角速度（rad/s）；本帧 yaw += turn*dt
  attack: boolean;                // 按住 = 冷却就绪自动攻击（3m / ±75° / 最近敌人）
  block: boolean;                 // 按住格挡；false→true 上升沿开启 0.18s 弹反窗
  skill: boolean;                 // 按住；内部上升沿触发余烬冲刺（松开再按且冷却就绪）
  attackDirX?: number; attackDirZ?: number;  // 可选：普攻事件/挥砍表现方向（VR 不再用它判命中）
  meleeSweep?: readonly BladeContact[];       // 可选：VR 普攻的真实剑刃轨迹（根/尖 XZ）；提供后不走 3m 自动索敌
}
```

`BladeContact` 为 `{ baseX, baseZ, tipX, tipZ }`（剑根/剑尖在地面上的投影）。VR 每帧挥砍时传入单帧样本数组；核心把它们连成时间序列，逐敌人检测剑身静止线段、相邻帧剑根/尖端运动边与敌人圆的相交，以及扫掠四边形是否包含圆心。非法样本（NaN/Infinity/退化线段）会被跳过并断开前后桥接；空数组表示挥空。提供 `meleeSweep` 的 VR 轨迹挥砍**无固定攻击冷却、不写入 `attackCooldown`**，攻速由玩家真实挥臂回摆（`SwingDetector` 重新武装 + 0.2s 最短间隔）决定。桌面 `gatherInput` 不写 `meleeSweep`，仍走 0.55s 冷却与原自动索敌逻辑。

| 生产者 | 产生内容 |
|---|---|
| `main.ts` 桌面键鼠 | WASD → `moveX/moveZ`；鼠标 → `turn`（另有 pendingYaw 逐帧消费）；左键 → `attack`；右键 → `block`；Shift → `skill`；奖励键/Enter/Esc/F3 等 UI 快捷键不进核心 |
| `XrSession`（`src/render/xr.ts`） | 右手握持点本地位移经 `SwingDetector` 识别挥舞 → `meleeSwingEdge`（普通攻击真值）；右手扳机按下沿 → `swordQiEdge` × `triggerPressed`（**能量满 100 时**释放 X 型双剑气，能量由近战命中累积，与挥舞解耦；扳机仍用于菜单确认）；右手瞄准射线 → `attackDirX/Z` 仅用于事件/表现方向；左握持 → `block`；button4 上升沿 → `skill`；右摇杆瞬转经 `setYaw` 直接改核心；左摇杆平移 → `moveX/moveZ`（`xrMath.stickToMove` 映射）；右握持+左摇杆传送由 XR 层校验落点后写 `engine.state.player.x/z` |

- 桌面与 VR 的输入在 `main.ts` 合并为同一 `InputState`；暂停/奖励/结算时 `main.ts` 不推进战斗（XR 中右扳机在非战斗界面用于点 UI / 开始 / 重开）。VR 战斗中，普攻成功触发时 `main.ts` 在 `gatherInput` 之前调用 `stage.getSwordBladeContact()`：把右手 `swordRoot` 下剑根 `(0,0,0.24)` 与剑尖 `(0,0,1.45)` 经世界矩阵投影到 XZ，写入 `input.meleeSweep`；若取不到有限坐标则传空数组（不回退自动索敌）。
- XR 的传送不是核心方法：`main.ts` 在 `phase==='combat' && teleportEnabled && 落点合法` 时直接写 `engine.state.player.x/z`，下一帧由 `Stage.sync` 反映；规则层只提供 `isWalkable`。

## 6. 渲染适配（核心 → Babylon）

- **坐标系**：x/z 为地面平面，y 向上；核心 yaw=0 面向 **+z**，`forward = (sin(yaw), cos(yaw))`，`right = (cos(yaw), -sin(yaw))`。玩家 `(x,z)`、朝向 `yaw` 是唯一规则位置；HUD/伤害数字只做屏幕或世界空间投影。
- **相机**：桌面相机在玩家 x/z，眼高 `DESKTOP_EYE_HEIGHT = 1.6`，俯仰限制 `PITCH_LIMIT = 1.1`；受击/弹反/冲刺时有轻微**纯视觉**相机反馈（不回写规则、不参与判定）。XR 模式下 `Stage.setXrMode(true)` 关闭该反馈，视点由头显姿态提供、rig 仍同步核心 yaw；**头显物理位移不回写核心 x/z**。
- **每帧顺序**（`main.ts` 驱动）：构建 `InputState` → `engine.update(dt, input)`（仅战斗）→ 立即 `stage.consumeEvents(state.events)` 与音频/震动消费 → `stage.sync(state, dt, time)` → UI/VR 面板刷新。`Stage.setRoom/setPlayer/clearRoomVisuals` 用于房间切换与重置。
- **对象池与零分配**：敌人、弹丸、特效、浮动伤害数字由 `Stage` 维护固定对象池与可复用向量，按状态显隐/复用，不在每帧 `new` 网格或大对象；`Stage.meshCount()` 供性能面板统计。
- **材质与光照**：`materials.ts` 共享炭黑/暗红/琥珀/霜蓝材质，使用 `StandardMaterial` 与 emissive；禁用实时阴影与后处理，靠自发光和颜色区分预警/弹丸/受击。
- **职责文件**：`scene.ts`（Stage：环境、相机、对象池、同步、事件表现、桌面/XR 武器挂载）、`models.ts`（程序化网格）、`materials.ts`、`fx.ts`（爆炸/预警/弹道/浮字）、`vrpanel.ts`（VR 面板）。场景不读取键盘/手柄，也不改核心数值。

## 7. WebXR 方案与 PICO 4 映射

- **进入 VR**：由用户点击按钮触发（不自动申请权限）。首次进入先显示**安全确认层**；确认后写入 `vrSafetyAcknowledged=true`，才通过 Babylon WebXR 体验/helper 请求 `immersive-vr` 会话。会话失败/不支持时在 `xr-status` 与 toast 显示中文原因，不抛未捕获异常。
- **安全上下文**：WebXR 需 HTTPS 或 localhost（或 `adb reverse` 的 localhost）；直接 `http://<局域网IP>:5173` 通常不可用，应经 HTTPS 反代或端口转发（见 README）。应用不内置证书脚本/离线缓存。

| 输入 | 实际绑定 | 行为（以 `src/render/xr.ts` 与 main 分发为准） |
|---|---|---|
| 右手扳机 | button 0 | 战斗：按下沿释放 X 型双剑气（**能量满 100 才能释放**，近战每命中 +16、暴击 +24；沿视线前方 90° 扇形推进 3m；普攻由右手挥舞触发）；大厅/结算：按下沿开始/重开；奖励：射线选卡；暂停：按下沿继续 |
| 左手握持 | button 1（squeeze） | 按住格挡；按下上升沿进入 0.18 s 弹反窗口 |
| 冲刺 | button 4，任一柄（左 A / 右 X） | 按下沿触发余烬冲刺；按住不连发 |
| 暂停 | button 5，任一柄（左 B / 右 Y） | 仅战斗与奖励阶段按下沿切换暂停；暂停中右扳机可继续 |
| 左手摇杆 | 默认 | **连续平移**：前推为前、后拉为后、左右为横移；相对角色朝向，死区 0.18，斜向不加速；仅战斗阶段生效 |
| 右握持 + 左手摇杆 | 按住右手 squeeze（button 1）+ 左摇杆偏转 | 战斗且 `teleportEnabled=true` 时切换为传送瞄准 → 松开左摇杆回中或松开右握持执行（见下）；瞄准期间暂停左摇杆平移 |
| 右手摇杆 | 左右拨动 | 分段瞬转：`|X|>0.55` 触发一次，回中 `|X|<0.3` 才能再触发，冷却 0.25 s，每步 30°/45°（`snapTurnDeg`，默认 45°），右为正 |
| 手柄射线 | 右手控制器 | 指向 VR 面板/奖励卡，命中卡牌高亮；扣扳机选卡 |

- **平移**：`xr.ts` 每帧读取左摇杆轴，交给纯函数 `src/render/xrMath.ts::stickToMove(lsx, lsy)`（死区 0.18、线性重映射、斜向模长 ≤1、非有限值归零），写入 `XrFrameInput.moveX/moveZ`；`main.ts::gatherInput` 在 XR 模式原样填入核心 `InputState.moveX/moveZ`，核心按 yaw 转为世界位移并套用与 WASD 相同的速度、碰撞与格挡/硬直修正。右握持传送瞄准时 `moveX/moveZ` 置 0。
- **传送（非抛物线）**：仅战斗且 `teleportEnabled` 开启，并且**右手握持（squeeze，button 1）按住**；此时左摇杆偏转 >0.4 才开始瞄准。方向优先左手柄前向射线在地面的水平投影，取不到时用摇杆方向随朝向；距离 = 摇杆幅度映射 **0.8–8 m**；从 0.5 m 起每 0.4 m 采样 `isWalkable(x, z, 0.35)`（只查边界与圆柱，**不查敌人**），遇阻停在上一个合法点；地面落点环合法为**霜蓝**、非法为**暗红**；松开左摇杆回中或松开右握持时，若最远合法点 ≥0.5 m 才写核心 `player.x/z`，否则取消。仅推左摇杆（未按右握持）不会进入传送。结束时若左摇杆仍偏转超过死区，`teleportStickLatch` 会锁住平移，直到摇杆回中一次才恢复，防止落地后立刻前冲。
- **震动**：检测手柄 `hapticActuators` 能力；`haptics` 默认 **false**，开启后按事件震动（弹反/受伤/格挡/命中），不支持时静默降级，不报错、不阻断输入。
- **VR 内 UI**：`VrPanel` 以画布纹理面板挂在角色 rig 前方（`(0,1.55,2.35)`，随 yaw 不随头部俯仰），状态变化且距上次重绘 ≥200 ms 才重画；右手射线与面板平面求交，命中奖励卡（序号 0/1/2）后高亮，并由扳机触发选择。桌面 DOM 覆盖层在 VR 中不显示，关键状态由 VR 面板接管。**贴图方向**：`DynamicTexture.update(true)` 必须翻转 Y，画布顶行才会对齐平面顶边；`CreatePlane` 加 `DOUBLESIDE` 时朝向玩家（local -Z 侧）的是原始 UV 面，不要加 `backUVs` 翻转它，否则玩家看到的面会水平镜像。UV 拾取按面板局部坐标 `u=localX/PANEL_W+0.5, v=localY/PANEL_H+0.5` 计算。
- **验证边界**：本机**没有 PICO 4 真机**，所有 VR 行为仅经过代码审查、桌面模拟与“不支持 XR”路径验证；真机验证清单交给用户执行 [`docs/PICO_CHECKLIST.md`](PICO_CHECKLIST.md)，文档不声称真机实测通过。

## 8. 存档 schema（两个独立 key）

| 存储键 | 归属 | 内容 |
|---|---|---|
| `ember-corridor.save.v1` | `src/core/save.ts`（核心） | `version: 1`、`bestFloor`、`victories`、`runs`、`unlockedUpgrades`、`lastSeed`、`history`（最多 20 条）、`settings` |
| `ember-corridor.renderer-prefs.v1` | `src/ui/settings.ts`（渲染端偏好） | `haptics: boolean`（默认 false）、`vrSafetyAcknowledged: boolean`（默认 false） |

**核心 `settings` 白名单仅 6 项**：`snapTurnDeg: 30 | 45`（默认 45）、`teleportEnabled`（默认 true）、`seatedMode`（默认 false；VR 坐姿模式，见下）、`muted`（默认 false）、`volume`（默认 0.8，范围 0–1）、`mouseSensitivity`（默认 1.0；UI 范围 0.4–3.0，核心接受有限正数）。**`haptics` 与 `vrSafetyAcknowledged` 不属于核心存档**，不要写进 `save.settings`。

- **坐姿模式**：`xr.poll(..., seatedMode, ...)` 开启时按 `rigCamera.position.y`（local-floor 实时头高）计算抬升 `clamp(1.6 − headY, 0, 1.25)`，以 `dt×6` 平滑逼近（差值 >0.5 m 直接跳变），写入 `rig.position.y`（默认 0）；退出 XR 或未取到头高时归零。命中判定是 2D，不受抬升影响；只纠正相机/手柄的视觉高度。

| 核心 API（`src/core/save.ts` 导出） | 行为 |
|---|---|
| `defaultSave()` | 生成版本 1 默认存档（`SAVE_VERSION = 1`、`SAVE_STORAGE_KEY = 'ember-corridor.save.v1'`） |
| `loadSave(storage?)` | 读取、JSON 解析与逐字段校验；缺失/损坏/旧值/越界回退默认或默认值，不崩溃 |
| `storeSave(data, storage?)` | 写回并返回是否成功（存储不可用/配额满返回 false） |
| `recordRun(save, state, date?)` | 结算时更新 `runs/victories/bestFloor/lastSeed/history`（历史记录截断到 20 条） |
| `updateSettings(save, patch)` | 只接受白名单字段并净化非法值，返回新设置对象 |

```ts
// 结算（仅首次进入 victory / defeat 时由 main.ts 调用一次）
const result = recordRun(loadSave(), engine.state);
storeSave(result);
// 渲染偏好单独读写，不与核心存档混用
const prefs = loadRendererPrefs();  // { haptics: false, vrSafetyAcknowledged: false }
storeRendererPrefs({ ...prefs, haptics: true });
```

- **持久化边界**：只记录已结束的本局（胜利/失败）；中途放弃/返回大厅不计 `runs`。核心不直接访问 `localStorage`，一律经 `StorageLike`，便于单测注入坏数据；损坏存档回退默认值后继续可玩。

## 9. 性能预算落地

- 目标 72 FPS ≈ **13.8 ms/帧**。渲染预算：三角形 ≤150k、draw call ≤80、纹理 ≤1024，禁用实时阴影与后处理。
- 落地手段：敌人/弹丸/特效/浮字对象池复用；共享材质与几何、实例化或按需合并；每帧同步只做数值拷贝，不创建网格/材质/数组字面量；VR 面板限频重绘（≥200 ms）；`Stage.meshCount()` 与 `engine` 的 `stats` 供 HUD 读取。
- **游戏内 HUD**：显示 FPS、帧时间（ms）、活动网格数（性能面板标为“绘制”）与战斗信息；Babylon 9 没有公开的 draw call 计数接口，因此“绘制”项以 `Stage.meshCount()` 活动网格数显示，draw call ≤80 仍只是预算目标。桌面 F3/P 开关性能面板；预算未在 PICO 4 上实测（见 §10）。

## 10. 测试与验证范围

| 层 | 工具 / 入口 | 结果与边界 |
|---|---|---|
| 纯逻辑单测 | Vitest：`tests/core-engine.test.ts`、`tests/core-save.test.ts`、`tests/smoke.test.ts`、`tests/xr-controls.test.ts`、`tests/xr-swing.test.ts`、`tests/sword-qi.test.ts`、`tests/blade-sweep.test.ts`、`tests/render-feedback.test.ts` | **206/206 通过**：种子复现、房间/奖励、12 词条叠加、格挡/弹反/冲刺、X 型双剑气扇形推进命中与**近战充能能量制**（普攻每命中 +25、暴击 +37.5、弹反 +20，满 100 才能释放、释放清零、跨房间保留）、Boss 阶段与循环、存档校验/回退/记录（含 `seatedMode` 白名单）等；`xr-swing.test.ts` 覆盖 VR 挥舞识别（速度/位移/窗口/重装填，与扳机剑气解耦），`xr-controls.test.ts` 覆盖 VR 左摇杆方向、死区、连续重映射、斜向模长与非法值兜底，`blade-sweep.test.ts` 覆盖剑身静态线段/连续扫掠几何、多目标穿透、每敌一次、各自暴击、挥空冷却、非法样本和桌面自动索敌兼容，`render-feedback.test.ts` 覆盖普通敌人血条的距离缩放、上限与定位 |
| 桌面端到端 | `scripts/browser-acceptance.mjs`（headless Edge + `puppeteer-core`） | 独立验收 **39/39 项通过**，见 [`docs/acceptance/REPORT.md`](acceptance/REPORT.md) 与 `docs/acceptance/browser-result.json`；覆盖标题→战斗→奖励→Boss→结算、设置、存档与错误路径。完整 7 层循环部分推进借助 `?debug=1` 的无敌/清房加速；真实键鼠完成移动、视角、冲刺、格挡、持续攻击击杀 1 个敌人与真实按 `Q` 释放剑气（HUD 冷却 + 击杀 + 加分），未做真人纯操作全流程通关，也未测帧率/难度平衡 |
| 渲染冒烟 | Edge headless + SwiftShader | 仅证明可渲染、不崩溃；FPS 不具代表性，**不声称达到 72 FPS** |
| VR | 类型检查 + 14 项输入/挥舞纯函数单测 + 11 项剑刃轨迹判定测试 + 桌面预览（面板正面截图）+ 不支持 XR 路径验证 | **PICO 4 真机未验证**：真实手柄输入、右手挥舞触发普攻与扳机按下释放 X 型双剑气（近战充能能量制）的真机手感、**真实剑刃轨迹命中与手/剑模型对位**、左摇杆平移、右握持+左摇杆传送、分段瞬转、坐姿模式抬升、震动、安全确认层、VR 面板实机可读性与奖励射线、**新大剑/盾牌建模与挥砍拖尾、命中反馈、血条在头显内的可读性与帧开销**、一体机帧率均待 [`docs/PICO_CHECKLIST.md`](PICO_CHECKLIST.md) 执行 |

**已知限制（不要写成已实现）**：XR 头显的物理位移不回写核心坐标（规则位置始终是 `state.player.x/z`）；传送可落在敌人附近（`isWalkable` 不校验敌人）；不支持局内续玩存档；PICO 真机与 72 FPS 未验证。

**其他口径**：性能面板的“绘制”是活动网格数而非真实 draw call；程序化音效只验证调用不报错、未做人耳试听；设置弹层为 2D DOM，VR 会话内不显示。
