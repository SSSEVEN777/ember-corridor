# 余烬回廊 · Ember Corridor

面向 PICO 4 / WebXR 的第一人称动作肉鸽垂直切片，桌面浏览器可键鼠直接试玩。低多边形四色熔炉世界（炭黑 / 暗红 / 琥珀 / 霜蓝），一局六间试炼厅 + 熔炉典狱长 Boss，12 种可叠层的余烬 / 霜蚀 / 疾风词条。

## 在线试玩（永久 HTTPS 链接）

- 源码仓库：<https://github.com/SSSEVEN777/ember-corridor>（`main` 分支）
- GitHub Pages：**<https://ssseven777.github.io/ember-corridor/>**（强制 HTTPS，可信证书；PICO 4 浏览器可直接进入 WebXR，且电脑关机后仍可访问）
- 更新线上版本：改完代码后执行 `pnpm deploy:pages`（重新构建 `dist/` 并推送到 `gh-pages` 分支）；源码变更另行 `git add && git commit && git push` 到 `main`。
- `vite.config.ts` 中 `base: './'` 使构建产物使用相对资源路径，适配 `/ember-corridor/` 子路径部署。

## 当前实现状态

| 范围 | 状态 | 依据 |
| --- | --- | --- |
| PICO 4 真机 | **未验证**：本机没有 PICO 4，WebXR 真机行为一律待核实 | 按 [docs/PICO_CHECKLIST.md](docs/PICO_CHECKLIST.md) 逐项执行并记录 |
| 桌面闭环（独立验收） | 浏览器主验收 **39/39 PASS**，`pageerror` / `console.error` / `requestfailed` 均为 0；真实键鼠完成移动、视角、冲刺、格挡、7.4s 持续攻击（真实击杀 1 个）与**真实按 `Q` 释放剑气**（HUD 就绪→冷却、击杀 1 个、加分），完整 7 层循环用调试钩子加速清房 | [docs/acceptance/REPORT.md](docs/acceptance/REPORT.md)、[docs/acceptance/browser-result.json](docs/acceptance/browser-result.json) |
| 工程命令 | `pnpm typecheck` exit 0；`pnpm test` **180/180**（新增 `tests/render-feedback.test.ts` 的 4 项血条缩放/定位，另有 `tests/blade-sweep.test.ts` 11 项 VR 剑刃轨迹判定）；`pnpm build` exit 0 | 见 `docs/acceptance/browser-result.json` 与本轮测试输出 |
| 自测证据 | 历史快照：渲染层自测冒烟 **94 项 PASS / 0 失败**，核心/存档/VR 输入 **150 项测试通过**；当前回归以 **180 项**为准 | [docs/render-evidence.txt](docs/render-evidence.txt)、[docs/evidence-core.txt](docs/evidence-core.txt) |
| 实时 WebXR 分支 | 代码级实现：`immersive-vr` 会话、手柄映射、瞬转、**左摇杆平移**、**右握持+左摇杆传送**、震动、VR 世界面板与射线选卡；面板贴图已修正 Y 翻转（桌面预览截图核对过）；桌面无头只验证了「不支持 WebXR」提示路径 | `src/render/xr.ts`、`src/render/vrpanel.ts`、`src/main.ts`、`src/render/xrMath.ts`；真机行为待按清单核对 |
| 性能 | 桌面无头（Edge + SwiftShader 软件 WebGL）验收快照约 4–14 FPS（随软件渲染环境波动），仅作「可渲染、不崩溃」冒烟；**不代表 PICO 4，也不宣称达到 72 FPS** | [docs/acceptance/browser-result.json](docs/acceptance/browser-result.json) 的 `softwareFps`、[docs/acceptance/REPORT.md](docs/acceptance/REPORT.md) §4、§7 |

> 独立验收脚本最近一次回归时间 2027-01-01 15:16（Asia/Shanghai），只覆盖桌面无头环境；验收报告正文保留首次验收的历史快照，当前以 `browser-result.json` 的最新记录为准，真机仍以 PICO 清单为准。

> **2027-01-01 晚间改动**：剑气改为 **X 型双剑气**——右手扳机按下沿（或桌面 `Q`）立即释放两条交叉剑气，沿视线前方 90° 扇形（±45°）推进 3m（9 m/s、约 0.33s），波前扫过的敌人各受 22 点固定伤害，冷却仍为 6s；不再需要「按住扳机挥动」，也不再是 4.2m 瞬时圆形范围。视觉为两条暖白内核 + 琥珀外晕的发光剑气条（对象池 `StreakPool`）。PLAYER_BASE 新增 `swordQiDistance=3.0`、`swordQiHalfAngleDeg=45`、`swordQiTravelSpeed=9.0`。回归：`pnpm typecheck`、`pnpm test`、**39/39 桌面验收**均通过；PICO 4 真机依旧未验证。

> **2027-01-02 改动（第一批砍杀手感）**：① **挥速加伤**——仅 VR 轨迹挥砍生效：剑速 ≤2.2 m/s 为 ×1.0，之后每快 1 m/s 伤害倍率 +0.28（`VR_SWING_SPEED` 在 `src/data/content.ts`），最快约 5.06 m/s 达到 ×1.8 封顶；倍率乘进整条普攻伤害链（暴击、烙印、碎冰、盾卫减伤之后仍生效），刀光更亮、命中音更响、命中播报「疾斩 ×1.xx」；桌面端固定 ×1.0。② **弹刀**——灰烬盾卫正面 60° 且未硬直时，VR 轨迹普攻触发：伤害按原有盾面减伤 ×0.25（仍参与暴击/烙印/碎冰计算），但不附加灼烧/减速/冻结/回响、不为终结技充能，出现「弹刀！」提示、金属铿锵声、火花与右手强震，引导绕后或攒终结技破盾；举盾格挡/弹反硬直仍照常生效，背面/侧面不受影响。③ **终结技「烈焰回旋斩」**——每次普通攻击有效命中充能 +1（多目标按命中数累积，被弹刀不计），满 12 点进入「就绪」，下一次普通攻击/挥砍（VR 挥空也会释放）自动替换为回旋斩并清空充能：以玩家为圆心 3.2m 半径（另按敌人半径放宽）内全部存活敌人各受一次 `玩家伤害 × 风舞倍率 × 2.5 × 暴击倍率`（基础 35 点）的火焰伤害，对盾卫先施加 0.9s 硬直并无视正面减伤；持有炽链词条时额外附带对应层数、3s 的灼烧；不触发回响/碎冰/烙印，也不为终结槽充能。就绪时有提示音、右手轻震与 HUD/VR 面板呼吸光。HUD 与 VR 面板新增「终结技」充能条。回归：`pnpm typecheck`、`pnpm test`（202/202）、`pnpm build` 通过；仍仅桌面无头与单测验证，未在 PICO 4 真机核对手感与音效。

## 验收截图

独立验收在 Edge headless + SwiftShader 软件渲染下拍摄（桌面 1440×900），只说明桌面渲染与界面在软件渲染下可用，不代表 PICO 4 画面或帧率。

![标题界面：余烬回廊、熔炉竞技场与操作说明](docs/acceptance/screenshots/01-title.png)

*标题界面（01-title.png）。*

![奖励三选一：疾风羽、霜触、霜甲三张卡](docs/acceptance/screenshots/04-reward.png)

*奖励三选一（04-reward.png）。*

![Boss 房：熔炉典狱长与 260/260 血条](docs/acceptance/screenshots/05-boss.png)

*Boss 房熔炉王座与熔炉典狱长（05-boss.png）。*

![性能面板：FPS 14、帧耗时 69.7 ms、绘制 21 meshes](docs/acceptance/screenshots/10-perf-panel.png)

*性能面板（10-perf-panel.png，SwiftShader 软件渲染，仅作冒烟）。其余 8 张——战斗、胜利、失败、设置与持久化、移动端标题、XR 不支持提示等——见 [docs/acceptance/screenshots/](docs/acceptance/screenshots/)。*

## 快速开始

环境要求：Node.js `^22.12.0 || ^24.0.0 || >=26.0.0`（`package.json` 的 `engines.node`），pnpm 10.28.2（`packageManager` 字段锁定）。

```bash
pnpm install
pnpm dev        # Vite 监听 0.0.0.0:5173；桌面打开 http://localhost:5173
pnpm build      # tsc --noEmit && vite build，产物在 dist/
pnpm preview    # 预览 dist/，监听 0.0.0.0:4173
pnpm test       # vitest run
pnpm typecheck  # tsc --noEmit
```

Windows PowerShell 若因执行策略拦截 `pnpm.ps1`，可改用 `cmd.exe /d /c "pnpm test"` 或 `pnpm.cmd test`。

## 操作方式

### 桌面键鼠

| 操作 | 输入 | 说明 |
| --- | --- | --- |
| 移动 | `W` `A` `S` `D` | 相对当前视角；斜向不会加速 |
| 视角 | 鼠标 | 点击开始或画布后请求指针锁定；未锁定时按住鼠标左/右键拖动也能转眼。灵敏度 0.4–3.0（默认 1.0） |
| 攻击 | 鼠标左键按住 | 核心在冷却就绪时自动出手：索敌 3m 内、正前方 ±75° 内最近的敌人，基础冷却 0.55s；不是手动瞄准判定 |
| X 型双剑气 | `Q`（单次按下） | 扇形推进技能：从玩家沿视线前方释放两条交叉剑气，以 90° 扇形（相对视线 ±45°）向前推进 3m（约 0.33s），扫过的敌人各受 22 点固定伤害（不暴击、不吃增伤词条）；冷却 6s，HUD 剑气条显示就绪/倒计时 |
| 格挡 / 弹反 | 鼠标右键按住 | 按住即格挡（基础减伤 70%，移速减半）；**按下瞬间**开启 0.18s 弹反窗口，弹反成功使攻击者硬直（普通敌人 1.5s、Boss 0.75s），随后 0.3s 内不能再次弹反，需松开再按 |
| 冲刺 | `Shift` | 按下瞬间触发一次余烬冲刺（需松开再按），冷却 6s：最远 4.5m、被柱/边界/敌人挡住即停；0.4s 无敌；对起点与终点 1.6m 内敌人各造成 8 点伤害 |
| 暂停 / 继续 | `Esc` | 战斗中暂停、恢复；奖励界面同样可暂停；指针锁定丢失或标签页隐藏会自动暂停。焦点在设置/安全弹窗时先关闭弹窗 |
| 性能面板 | `F3` 或 `P` | 切换右上角面板；仅性能显示，不影响战斗 |
| 开始 / 重开 | `Enter` | 大厅开始；胜利或失败后重开（新种子）。焦点在按钮或表单控件上时交给按钮自身，不重复触发 |
| 奖励三选一 | `1` `2` `3`（或小键盘） / 点击卡牌 | 仅在奖励界面生效；点击按钮同样可选 |
| 设置 | 标题或暂停里的「设置」 | 音量、静音、鼠标灵敏度、瞬转角、传送、震动 |

### PICO 4 手柄（按 `src/render/xr.ts` 与会话分发代码）

| 操作 | 手柄输入 | 行为 |
| --- | --- | --- |
| 开始一局 / 结算重开 | 右手扳机按下沿 | 大厅开局；胜利或失败结算页再开一局（新种子） |
| 攻击（挥舞） | 右手真实挥动 | **VR 普攻无固定攻击冷却，手多快就能砍多快**：按住扳机不再直接攻击，**挥动右手**即出手（识别阈值：0.12s 窗口内手柄速度 ≥ 2.2 m/s 且位移 ≥ 0.18m，手柄速度回落 < 1.0 m/s 后重新武装，最短间隔 0.2s，防止一次挥动重复结算）。挥舞边沿后 0.12s 结算轨迹。**命中完全按真实剑刃轨迹判定**：以实际渲染的剑身（右手握持点到剑尖）在地面投影线段与相邻帧之间的扫掠区域，检测是否碰到敌人身体（碰撞半径 + 12cm 剑宽容差）；不看角色朝向，不受 3m / ±75° 限制。可一次挥中多个敌人，每敌只结算一次并各自暴击。桌面端仍保持原有 0.55s 冷却与 3m / ±75° 最近敌人自动索敌 |
| X 型双剑气（技能） | **右手扳机按下沿（点按即可）** | 立即释放两条交叉剑气（桌面 `Q` 同款）：沿视线前方以 90° 扇形推进 3m，波前扫过的敌人各受 22 点伤害，冷却 6s；挥舞仍只触发普通攻击，冷却中点按扳机不释放剑气。VR 面板底部显示「剑气 就绪（按扳机释放）」或倒计时 |
| 格挡 / 弹反 | 左手 grip（squeeze）按住 | 同桌面：按住格挡，按下瞬间 0.18s 弹反窗口；弹反后需松开重按 |
| 冲刺 | 左手 `A` 或右手 `X`（按钮 4 按下沿） | 同桌面冷却 6s；按住不连发 |
| 终结技 · 烈焰回旋斩 | 无需按键：普攻命中攒满 12 点后，**下一次挥砍/攻击自动释放**（VR 挥空也放） | 半径 3.2m 内全体敌人受「玩家伤害 ×2.5 × 暴击」火焰伤害（基础 35 点），盾卫硬直 0.9s 并无视正面减伤，持有炽链时附加灼烧；充能条在 HUD 与 VR 面板 |
| 分段瞬转 | 右摇杆左 / 右（X 轴绝对值 > 0.55 触发一次） | 每次 30° 或 45°（默认 45°，设置可改）；回中（绝对值 < 0.3）后才能再次触发，冷却 0.25s；右为正（向右转） |
| 平面移动 | 左摇杆 | 战斗中相对角色朝向平移（前后左右）；死区 0.18，斜向不加速；推得越深越快。右手握持传送瞄准时自动让位给传送，不叠加移动 |
| 传送 | **右手握持（squeeze）+ 左摇杆并偏转（> 0.4）**，松开左摇杆回中或松开右握持执行 | 仅战斗阶段且设置 `teleportEnabled` 开启（默认开）；地面显示落点环：合法霜蓝、非法暗红；从 0.5m 起每 0.4m 采样，最远 8m（详见下）。关闭传送后，右握持不再拦截左摇杆，左摇杆照常平移 |
| 暂停 / 继续 | 左手 `B` 或右手 `Y`（按钮 5 按下沿）；暂停中右手扳机也可继续 | 仅战斗与奖励阶段可暂停 |
| 选奖励卡、面板交互 | 右手射线指向 + 右手扳机 | 奖励界面三张世界面板卡由射线悬停、扳机确认 |
| 震动 | 需先在设置里开启，设备不支持则静默 | 弹反：双手 0.6 / 80ms；受伤：双手 0.5 / 70ms；格挡：左手 0.35 / 50ms；命中或暴击：右手 0.3 / 35ms（强度与时长有上限） |

VR 移动细节：左摇杆单独操作时按角色朝向连续平移（前推前进、后拉后退、左右横移，前后与左右同时推时斜向不加速），核心负责碰撞、格挡/硬直时的减速与边界。传送时需同时**按住右手握持 + 左摇杆偏转超过 0.4**；传送方向优先取左手手柄前向射线在地面的投影，取不到时按左摇杆方向（上推为前）并随角色朝向旋转；落点用 `isWalkable(x, z, 0.35)` 只校验场地边界与柱子，**不校验敌人**；检测到阻挡即停在上一个合法点。松开左摇杆（回中）或松开右握持时，最远合法点 ≥ 0.5m 才执行。**若松开右握持时左摇杆仍推着，传送落地后会锁住左摇杆平移，直到摇杆回中一次才恢复，避免刚落地就继续前冲。** 瞬转与传送只改核心里的角色 yaw / 平面位置；头显自身追踪仍是 1:1，但**头显物理走动的偏移不会回写核心的玩家坐标**（碰撞、索敌与受击仍按角色平面坐标判定，见「已知限制」）。选卡进入下一房后角色回到该房出生点并面向场地中心。

VR 面板文字修复：此前 `VrPanel` 更新画布贴图时传了 `invertY=false`，整块世界面板在头显里上下颠倒、看起来像镜像；现改为 `texture.update(true)`（并移除了会翻转玩家一侧的 `backUVs`），面板标题、按钮与底部操作提示均正读。该结论来自桌面预览（用与玩家相同的相机/rig 变换拍下正面截图），**仍建议按 PICO 清单在真机核对**。

### 默认设置与存储

| 设置项 | 默认值 | 存储位置 |
| --- | --- | --- |
| 音量 `volume` | 0.8（滑块 80） | `localStorage['ember-corridor.save.v1']` 的 `settings` |
| 静音 `muted` | 关（false） | 同上 |
| 鼠标灵敏度 `mouseSensitivity` | 1.0（范围 0.4–3.0） | 同上 |
| 瞬转角 `snapTurnDeg` | 45°（可选 30°） | 同上 |
| VR 传送 `teleportEnabled` | 开（true） | 同上 |
| 手柄震动 `haptics` | **关（false）** | `localStorage['ember-corridor.renderer-prefs.v1']` |
| VR 安全确认 `vrSafetyAcknowledged` | **未确认（false）** | 同上 |

震动与安全确认不在核心存档白名单里，由 `src/ui/settings.ts` 用独立键保存；首次确认 VR 安全提示后写入 `true`，之后进入 VR 不再弹窗。若其他文档（如设计文档）写的默认值或键名与此不同，以本表和源码为准。

## 玩法速览

- **一局流程**：6 间普通房（余烬前厅 → 灰烬回廊 → 霜蚀井庭 → 铁卫回环 → 风蚀残垣 → 熔炉前庭）→ Boss 房熔炉王座。清空普通房后三选一（只出未满 2 层的词条，不重复）；选卡后进入下一房并回到出生点，第 6 次选卡后进入 Boss 房；击败 Boss 胜利，HP 归零失败。奖励与暂停阶段战斗不推进；中途放弃不计入存档局数，胜利/失败每局只记录一次。
- **生命与回复**：初始最大生命 100，HP 跨房保留。**选任意奖励卡进入下一房时回复 `round2(maxHp × 15%)`**（不超过上限，进 Boss 房同样生效）；`ember_heart` 熔火之心每次选取使最大生命 +20 并立即回复 20 点。除此之外没有其他回复来源（格挡只减伤）。
- **余烬（embers）**：击杀敌人累计的余烬值仅用于结算统计，局内没有商店或消费。

### 12 个词条（三流派 × 4，各最多 2 层）

| 流派 | 名称（id） | 稀有度 | 效果（n = 当前层数 1 或 2） | 最大层数 |
| --- | --- | --- | --- | --- |
| 余烬 | 烬刃 `ember_edge` | common | 主攻击命中且目标存活：附加 3.0s 灼烧，每 1.0s 造成 3×n 伤害（受熔火之心每层 +25% 增幅）；重复命中刷新时间，不重置跳伤节奏 | 2 |
| 余烬 | 余烬新星 `ember_nova` | rare | 玩家来源的击杀触发爆炸：3m 内其他敌人受 8×n 伤害；爆炸击杀不再连锁；Boss 死亡不触发 | 2 |
| 余烬 | 熔火之心 `ember_heart` | rare | 每次选取最大生命 +20 并立即回复 20 点（每层一次）；灼烧跳伤每层 +25% | 2 |
| 余烬 | 烙印 `ember_brand` | epic | 主攻击对处于灼烧状态的敌人伤害 ×(1 + 0.2n) | 2 |
| 霜蚀 | 霜触 `frost_touch` | common | 主攻击命中且目标存活：减速 20%×n（最多 40%），持续 2.5s，重复命中刷新 | 2 |
| 霜蚀 | 霜甲 `frost_armor` | common | 格挡减伤 +25%×n，与基础 70% 加法叠加，上限 95%（1 层即达上限） | 2 |
| 霜蚀 | 碎冰 `frost_burst` | rare | 主攻击对处于减速、冻结或硬直状态的敌人伤害 ×(1 + 0.3n) | 2 |
| 霜蚀 | 永冻 `frost_prison` | epic | 主攻击命中且目标存活时累计次数，跨敌人累计；达 4 次（2 层 3 次）冻结当前目标 1.2s（Boss 0.6s），触发后清零 | 2 |
| 疾风 | 疾风羽 `gale_feather` | common | 移动速度 ×(1 + 0.12n)（格挡中仍减半） | 2 |
| 疾风 | 锐眼 `gale_crit` | common | 暴击率 +10%×n（基础 5%，暴击倍率 2.0） | 2 |
| 疾风 | 回响 `gale_echo` | rare | 主攻击命中且目标存活后，以 25%×n 概率追加一次主伤害 60% 的打击；不暴击、不吃倍率与附魔、不再触发回响 | 2 |
| 疾风 | 风舞 `gale_dance` | epic | 普攻伤害 ×1.25^n；桌面攻击冷却 ×0.85^n（VR 挥剑无冷却，只享增伤） | 2 |

### 敌人与 Boss

| 敌人 | 生命 | 行为与威胁 |
| --- | --- | --- |
| 噬烬者 `stalker` | 30 | 直线追击；1.7m 内起手 0.4s 前摇，结算时仍在 1.7m + 0.25m 容差内则造成 9 点近战伤害 |
| 投火者 `cinder` | 22 | 保持约 6–9m 距离并横移；0.55s 前摇后发射 1 发 11 点弹丸（弹速 5.5）；弹丸可被格挡减伤或弹反 |
| 灰烬盾卫 `warden` | 55 | 近战 12 点；正面 ±60° 内受到的玩家主攻击仅 ×0.25，背面、侧面或被弹反硬直期间吃全额伤害；转向慢 |
| 熔炉典狱长 `boss` | 260 | 阶段一（HP > 130）：重砸（0.7s 前摇，3.2m 半径 18 点）与 5 发 ±50° 扇形弹幕（每发 12 点）交替。阶段二（HP ≤ 130）：重砸 → 7 发扇形 → 重砸 → 12 发 360° 环形弹幕（每发 10 点）循环；移速 ×1.4，招式冷却 ×0.75。被弹反硬直 0.75s |

数值权威为 [docs/CORE_API.md](docs/CORE_API.md) 与 `src/data/content.ts`；[docs/GAME_DESIGN.md](docs/GAME_DESIGN.md) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 为前期成文、现已按成品实现校准，若后续出现出入仍以 CORE_API.md、content.ts 和源码为准。

## 在 PICO 4 上运行（WebXR）

- **前提**：PICO Browser 支持 WebXR `immersive-vr`，手柄为 6DoF；页面必须是安全上下文（HTTPS，或浏览器认可的 localhost）。若按钮提示「当前设备未检测到 VR（桌面预览模式）」，先查这里。
- **方式 A（推荐兜底）**：`pnpm dev` 监听 `0.0.0.0:5173`，在 PC 上用 Caddy / Nginx 等把 5173 反向代理到局域网 HTTPS（证书与域名自备、被 PICO Browser 信任；页面所有脚本与资源都走 HTTPS，不能混用 HTTP）。
- **方式 B（免代理尝试）**：开启 adb 调试后执行 `adb reverse tcp:5173 tcp:5173`，在 PICO 浏览器打开 `http://localhost:5173`。部分 PICO Browser 版本不一定把经 adb reverse 的 localhost 视为安全上下文，**不保证能进入 VR**；失败就改用方式 A。
- 本仓库**不含**自签 HTTPS 服务器、证书脚本，也**不含** Service Worker 或离线缓存；直接访问 `http://<PC 局域网 IP>:5173` 通常不满足 WebXR 安全上下文。
- 进入 VR 后首次会先显示安全确认；确认后才会请求 `immersive-vr` 会话。若失败，界面会在 `xr-status` 与 toast 显示具体原因，记录原文再排查。
- 参考：[PICO Web 开发文档](https://developer.picoxr.com/document/web/)、[WebXR Samples](https://immersive-web.github.io/webxr-samples/)；真机逐步操作与记录表见 [docs/PICO_CHECKLIST.md](docs/PICO_CHECKLIST.md)。

## 如何继续写提示词 / 改这个项目

| 文件 | 用途 |
| --- | --- |
| [docs/prompts/PROJECT_BRIEF.md](docs/prompts/PROJECT_BRIEF.md) | 项目契约总提示词：角色、产品目标、平台与不可改边界 |
| [docs/prompts/MILESTONES.md](docs/prompts/MILESTONES.md) | M0–M5 里程碑提示词 |
| [docs/prompts/DEBUG_TEMPLATES.md](docs/prompts/DEBUG_TEMPLATES.md) | 症状 → 定位 → 修复的调试 / 返工模板 |
| [docs/prompts/TOOLCHAIN.md](docs/prompts/TOOLCHAIN.md) | 当前工具链基线、命令与已知坑点 |

给 AI 的任务型提示词建议写清：目标与范围（改哪些文件、要什么结果）、平台硬约束（PICO 4 / WebXR 安全上下文、仅一个运行时依赖 Babylon、核心层不依赖 Babylon/DOM）、可度量验收（命令、测试数、可观察现象）、不能改的边界（数值单一来源、写入范围、不得声称已验证），以及**本机无法真机验证的内容必须如实标注为待真机核对**。

接手改动前先读 [docs/acceptance/REPORT.md](docs/acceptance/REPORT.md) 第 7–9 节（环境限制、问题与建议（其中文档键名不一致已在校准后修复）、复现方式）；改动后至少回归 `pnpm typecheck`、`pnpm test`、`pnpm build` 与 `node scripts/browser-acceptance.mjs`。

## 目录结构

| 路径 | 内容 |
| --- | --- |
| `index.html`、`src/main.ts`、`src/styles.css` | DOM 骨架与样式；装配、帧循环、桌面键鼠输入、设置应用、震动脉冲、调试对象、`?seed` / `?debug` 处理 |
| `src/core/` | 纯 TS 规则层：`RunEngine` 状态机与战斗、房间/奖励种子生成、几何碰撞、RNG、存档；不依赖 Babylon 或 DOM |
| `src/data/content.ts` | 全部数值的单一来源：玩家、12 词条、敌人、Boss、7 个房间模板 |
| `src/audio/` | WebAudio 程序化音效与事件映射（无外部音频文件） |
| `src/render/` | Babylon 场景与相机（`scene.ts`）、低模与特效（`models.ts`、`materials.ts`、`fx.ts`）、世界血条缩放纯函数（`feedback.ts`）、XR 会话（`xr.ts`）、摇杆映射纯函数（`xrMath.ts`）、VR 世界面板与射线选卡（`vrpanel.ts`） |
| `src/ui/` | DOM HUD、菜单与弹窗、渲染层偏好（`settings.ts`）、DOM 辅助 |
| `tests/` | Vitest 8 个文件共 180 项：`core-engine.test.ts` 114、`core-save.test.ts` 30、`smoke.test.ts` 1、`xr-controls.test.ts` 5、`xr-swing.test.ts` 9、`sword-qi.test.ts` 6、`blade-sweep.test.ts` 11、`render-feedback.test.ts` 4 |
| `docs/` | 设计、架构、核心 API、自测证据与提示词包；真机清单 [docs/PICO_CHECKLIST.md](docs/PICO_CHECKLIST.md) |
| `scripts/browser-acceptance.mjs` | 独立验收脚本，可独立重跑：自动在 `127.0.0.1:4199` 启停静态服务与 headless Edge、执行 39 项检查并截图；可用 `EDGE_PATH`、`PUPPETEER_CORE_PATH`、`ACCEPTANCE_PORT` 覆盖 |
| `docs/acceptance/` | 独立验收产物：[REPORT.md](docs/acceptance/REPORT.md)（结论、逐项实测、截图审查、限制与建议）、`browser-result.json`、`logs/`、`screenshots/`（13 张） |

## 调试与验收

- **种子**：`?seed=42` 固定首局种子。纯数字种子每开一局（含结算重开与放弃后再开始）依次 +1（42 → 43 → 44 …）；非数字种子首局原样使用，之后为 `名字-1`、`名字-2`…；不带 `seed` 参数则每局随机。
- **调试门控**：仅当 URL 带 `debug=1`（或 `debug=true`）时，`window.__emberDebug` 才挂载写入类方法；否则只有只读 `snapshot()`。
- `window.__emberDebug.snapshot()` 始终可用，返回 `{ phase, roomIndex, hp, maxHp, rewardOptions, enemies, score, seed, x, z, yaw, upgrades, fps, paused, isXR }`（`enemies` 为存活敌人数，`score` 为核心 `stats.embers`），大厅阶段 `phase` 为 `'lobby'`。

| 方法（需 `debug=1`） | 实际行为与前提 |
| --- | --- |
| `killAll()` | 需要进行中的对局且处于 `combat`（`lobby` 或非战斗阶段返回 `false`）；当前房全部敌人走正常伤害与死亡流程，Boss 可杀并进入 `victory`，会正常累计击杀、余烬与通关统计 |
| `setHp(hp)` | 需要进行中的对局与有限数值；核心把 HP 钳到 `0..maxHp`；设为 0 后在下一次更新进入 `defeat` |
| `skipToRoom(index)` | 需要 `combat`，`index` 为 `0..6` 的整数；重建目标房（保留 HP、层数、统计），不推进已清房间数 |
| `invincible(enabled)` | 需要进行中的对局；仅 `true` 开启，开启后免伤（弹反仍先生效），不写入存档 |

注意：用调试方法打完一局会像正常对局一样写入 `ember-corridor.save.v1` 的 `runs` / `victories` 等统计（`docs/render-evidence.txt` 中正是用 `killAll()` 验证了胜利存档），不能当作正常通关证据。

- **自动化测试**：`pnpm test` 共 188 项（`smoke.test.ts` 1、`core-save.test.ts` 30、`core-engine.test.ts` 114、`xr-controls.test.ts` 5、`xr-swing.test.ts` 9、`sword-qi.test.ts` 6、`blade-sweep.test.ts` 11、`render-feedback.test.ts` 4、`combat-feedback.test.ts` 8），本轮 typecheck、188 项测试与构建均通过；历史摘录见 [docs/evidence-core.txt](docs/evidence-core.txt)（150 项 / 145 项时的旧快照）。
- **新增 VR 剑刃轨迹判定**：`bladeSweepHitsCircle` 纯几何检测（静止剑身、相邻帧连续扫掠、非法样本断开桥接）与 `RunEngine` 集成测试覆盖“背后轨迹命中、台前锥形无目标也能扫中、多目标各一次、各自暴击、挥空仍进冷却、无轨迹时桌面索敌不变”。渲染层每帧从右手握持剑模型的世界变换取剑根/剑尖投影到地面交给核心；**本次未在 PICO 真机采集真实挥砍手感与剑模型对位，仍待真机核对**。
- **武器与命中反馈优化**：右手大剑升级为六面剑身/厚脊/剑肩/锥尖与发光刃缘、血槽、菱形符文和宝石护手，左手盾牌补上正确朝向的半透明霜蓝内盘、包边、铆钉与符文；`Stage` 为挥砍增加由剑尖驱动的 `TrailMesh` 残影光带，命中/暴击沿用各自音效，并分别增强剑身发亮、叠加镜头微震与独立触觉脉冲（暴击 > 普通命中）；普通敌人血条改为每敌独立材质，随玩家距离缩放并抬高到敌人模型上方，避免互相串色和遮脸（`enemyBarScale`/`enemyBarY` 4 项单测）。**这些视觉与手感只经过单测、桌面无头渲染截图核对，未在 PICO 4 真机检查手势观感、拖尾开销或触觉强度。**
- **渲染层自测证据**：[docs/render-evidence.txt](docs/render-evidence.txt)——历史上桌面无头 Edge + SwiftShader 记录 94 项冒烟全过、构建与 bundle 体积、移动端 390×844 布局与软件渲染 FPS。该历史冒烟脚本不在仓库内；本仓库可重复执行的测试是上面的 180 项。
- **独立验收**：2027-01-01 15:16 在武器与反馈优化后重跑 `scripts/browser-acceptance.mjs`，**39/39 PASS**，错误计数全 0（typecheck、180 项测试、构建均通过）；[docs/acceptance/REPORT.md](docs/acceptance/REPORT.md) 与旧日志保留历史快照，当前机器可读结果见 [docs/acceptance/browser-result.json](docs/acceptance/browser-result.json)，本次原始输出见 `docs/acceptance/run-latest.log`。真实键鼠部分覆盖标题 → 开局 → 移动 / 视角 / 冲刺 / 格挡 / 持续攻击 / **按 `Q` 剑气** → 奖励三选一 → 七层 → Boss → 胜利 / 失败 → 重开 / 回大厅 → 暂停 / 性能面板 → 设置持久化 → 无 XR 提示 → 移动端布局。
- **验收边界**：真实键鼠只打到第 1 房击杀 1 个敌人，完整七层与 Boss 由 `invincible` / `killAll` 等调试钩子加速；未做真人纯键鼠全流程通关，未验证难度平衡，右键格挡只断言了无异常 / 未暂停 / 状态保持（减伤与弹反由核心单测覆盖）。无头环境 `navigator.xr.isSupported` 为假，只验证了点击「进入 VR」走「当前设备未检测到 VR（桌面预览模式）」提示且不崩溃；首次安全确认层、真实 XR 会话、手柄输入、震动、瞬转、传送、VR 面板射线选卡均未在真机执行。**VR 真实剑刃轨迹普攻、左摇杆平移、右握持+左摇杆传送、面板文字方向修复，以及本轮武器建模、挥砍拖尾/命中反馈、世界血条与震动强度只做了代码/单测/桌面预览核对，未在 PICO 4 真机实机验证。**
- **重跑验收**：在项目根执行 `node scripts/browser-acceptance.mjs`（或 `cmd.exe /d /c "node scripts\browser-acceptance.mjs"`）；脚本自动在 `127.0.0.1:4199` 启停静态服务与 headless Edge、使用临时浏览器 profile，机器可读结果写入 [docs/acceptance/browser-result.json](docs/acceptance/browser-result.json)，最终日志见 [docs/acceptance/logs/browser.log](docs/acceptance/logs/browser.log)。需本机有 Edge 与 `puppeteer-core`，可用 `EDGE_PATH`、`PUPPETEER_CORE_PATH`、`ACCEPTANCE_PORT` 覆盖路径与端口（详见报告 §9）。
- **2027-01-01 玩法与战斗反馈升级**：新增连击势（3/5/8/12 连击升档播报「连击/炽烈/熔锋/无双」、3.2s 断连、受击中断）、多杀播报（双杀/三杀/四杀/席卷）、桌面命中顿帧（封顶 90ms，VR 关闭）、受击方位弧、低血量脉动暗红边缘、剑气/冲刺就绪提示音与光晕；纯逻辑在 `src/core/combatFeedback.ts`，桌面 HUD 与 VR 面板共用。回归 **188/188 单测**、浏览器验收 **40/40 PASS**（新增 S5.boss-feedback：Boss 房真实键鼠连续攻击出现连击 HUD 与「连击 · 3 连击」升档播报，无报错）。源码推送到 `https://github.com/SSSEVEN777/ember-corridor`，构建部署到 **https://ssseven777.github.io/ember-corridor/**（HTTPS，PICO 4 可直接进入 WebXR）；以后每次改动执行 `pnpm deploy:pages` 同步线上版本。

## 已知限制（如实）

- 本机**没有 PICO 4 真机**：独立验收只覆盖桌面无头环境；进入 / 退出 VR、首次安全确认层、手柄各键映射（含新增左摇杆平移与右握持+左摇杆传送）、**真实剑刃轨迹命中与手感（剑模型对位、挥动阈值、挥空/冷却）**、瞬转与传送方向、震动强度、VR 世界面板可读性与三卡射线选卡、**大剑/盾牌模型观感、挥砍拖尾开销、命中/暴击反馈强度与血条在头显中的可读性**以及 72FPS 预算，只做到代码实现、类型/单测与桌面预览，尚未真机验证。真机上如果左摇杆前后/左右方向相反，或平移中头晕，请记录并按 PICO 清单反馈；当前没有“关闭平滑移动”的设置开关，只有 `teleportEnabled` 控制传送是否启用。
- 桌面无头测试使用 SwiftShader 软件渲染（自测阶段约 13–31 FPS，独立验收快照随环境约 4–14 FPS），不代表 PICO 4 或带 GPU 的桌面浏览器；真实帧率与 72Hz 预算需真机采样。
- 独立验收的完整七层通关由调试钩子加速，不是真人纯键鼠通关；右键格挡只验证输入稳定、未暂停、不崩溃，减伤与弹反由核心单测覆盖；真实击杀由快照与日志证实（`enemies 2→1`、`score 0→10`）。
- 无头环境点击「进入 VR」只会走到「未检测到 VR」提示；`vrSafetyAcknowledged` 与 `haptics` 所在的 `ember-corridor.renderer-prefs.v1` 在默认环境不会创建，偏好取默认 `false`，符合实现，相关分支需真机验证。
- 音效为程序化合成，**未做人耳试听**，只验证了调用不报错。
- Babylon 9 没有公开的 draw call 计数接口，性能面板「绘制」一项回退为网格数显示；这是渲染指标的口径限制，不是绘制次数。
- 首次进入 VR 必须先在安全确认里点「继续」；不确认不会请求会话。
- XR 下核心角色平面坐标只由出生点与传送落点决定，头显物理走动的偏移不会写回核心：画面中走动 1:1，但靠身体闪避不改变核心的受击 / 碰撞位置。这是当前源码的实际行为，是否可接受需真机核对。
- 不提供多人在线、商店/内购、局外持久构筑或离线游玩（无 Service Worker）。
- 独立验收时曾记录旧存档键名与字段归属的文档不一致（[docs/acceptance/REPORT.md](docs/acceptance/REPORT.md) §8）：`docs/GAME_DESIGN.md`、`docs/ARCHITECTURE.md` 当时仍写 `ember-corridor-save-v1`，并把 `haptics` / `vrSafetyAcknowledged` 写进该存档。该问题后续已由设计文档同步修正——两文档均已按成品实现校准，旧键名不再出现；验收报告作为当时快照保留该历史记录，当前以校准后的文档、[docs/CORE_API.md](docs/CORE_API.md)、`src/data/content.ts` 与 `src/` 为准。
- 验收截图 `08-settings.png` 打开设置时左下仍保留性能面板（不遮挡、按钮可点，报告列为非缺陷）。
- 项目尚未声明许可证（仓库内没有 LICENSE 文件）；在添加许可证前默认保留所有权利。

## 继续深入

- [docs/GAME_DESIGN.md](docs/GAME_DESIGN.md) · [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/CORE_API.md](docs/CORE_API.md)
- [docs/prompts/PROJECT_BRIEF.md](docs/prompts/PROJECT_BRIEF.md) · [docs/prompts/MILESTONES.md](docs/prompts/MILESTONES.md) · [docs/prompts/DEBUG_TEMPLATES.md](docs/prompts/DEBUG_TEMPLATES.md) · [docs/prompts/TOOLCHAIN.md](docs/prompts/TOOLCHAIN.md)
- [docs/PICO_CHECKLIST.md](docs/PICO_CHECKLIST.md)（PICO 4 真机手动验证清单）
- [docs/acceptance/REPORT.md](docs/acceptance/REPORT.md) · [docs/acceptance/browser-result.json](docs/acceptance/browser-result.json) · [docs/acceptance/screenshots/](docs/acceptance/screenshots/)（独立验收报告、机器可读结果与 12 张截图）
- [docs/render-evidence.txt](docs/render-evidence.txt) · [docs/evidence-core.txt](docs/evidence-core.txt)
