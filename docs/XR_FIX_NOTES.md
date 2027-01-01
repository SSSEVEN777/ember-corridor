# XR 黑屏修复记录（PICO 4 点「进入 VR」后卡在进入阶段）

记录时间：2026-12-30 · 范围：`src/main.ts`、`src/render/xr.ts`（未改 core / data / tests / package.json / vite.config.ts / README）

## 1. 真机环境（由主代理/用户在 PICO 上确认）

- 设备：PICO 4，OS 5.13.7，PicoBrowser/3.3.56（Chromium 105 内核）
- 访问方式：公网 HTTPS 隧道，完整页面已加载（标题/按钮可见），点击「进入 VR」后黑屏并一直停在进入阶段
- 桌面（Edge headless）验收当时全绿 —— 该问题只在沉浸式 XR 会话中出现

## 2. 根因

`src/main.ts` 之前用 `window.requestAnimationFrame(frame)` 自建主循环，并在 `frame()` 里直接 `scene.render()`，**从未把循环注册到 Babylon engine 上**（没有 `engine.runRenderLoop`）。

Babylon 9.40 的 `WebXRSessionManager.runXRRenderLoop()`（`node_modules/.pnpm/@babylonjs+core@9.40.0/node_modules/@babylonjs/core/XR/webXRSessionManager.js`）：

- L474–512：设置 `engine.customAnimationFrameRequester = { requestAnimationFrame: cb => session.requestAnimationFrame(cb), renderFunction: (timestamp, xrFrame) => { currentFrame = xrFrame; onXRFrameObservable.notifyObservers(xrFrame); this._engine._renderLoop(); } }`，并 `window.cancelAnimationFrame(this._engine._frameHandler)`（L510）接管帧调度，随后只调用一次 `this._engine._renderLoop()`（L512）。
- `AbstractEngine._renderLoop()`（`Engines/abstractEngine.pure.js` L503）：执行 `_processFrame(timestamp)` 后，**只有 `this._activeRenderLoops.length > 0`** 才会 `_queueNewFrameForRenderLoop()`（L530：优先用 `customAnimationFrameRequester.requestAnimationFrame`）。
- `runRenderLoop(renderFunction)`（L543）才是把回调放进 `_activeRenderLoops` 的唯一入口。

因此旧实现下 `_activeRenderLoops` 为空：`runXRRenderLoop()` 的首次 `_renderLoop()` 之后不会再向 `XRSession` 请求下一帧，`onXRFrameObservable` 不再触发，`WebXRExperienceHelper.enterXRAsync()` 里 `onXRFrameObservable.addOnce(() => _setState(IN_XR))` 永远不会执行（`webXRExperienceHelper.js` L104–221）→ 体验状态永远停在 `ENTERING_XR` → 帧缓冲没有新帧，头显黑屏卡死。桌面窗口模式下 `window.rAF` 可用，所以桌面验收发现不了。

## 3. 改动摘要

### `src/main.ts`（1359 行）

| 位置 | 改动 |
| --- | --- |
| L1124–1150 | `frame()` 改为 `function frame(): void`，内部 `const now = performance.now()`（`runRenderLoop` 回调是无参的 `renderFunction()`），不再自行 `requestAnimationFrame`；仅在 `xr.isInXr` 时记录一次 `first in-xr frame processed` 诊断日志 |
| L1226–1242 | `scene.render()` 的 catch：`engine.stopRenderLoop(frame)` + `console.error('[ember] render failed', err)`；XR 中额外 `hud.toast(...)` 并 `void xr.exit()` 尝试退回桌面层，不弹出桌面错误页；桌面保持原错误页逻辑 |
| L1345–1346 | 启动改为 `engine.runRenderLoop(frame)`（删除 `rafId` 变量与 `window.requestAnimationFrame(frame)`） |
| L1019–1028 | `xr.onStateChanged`：进入与退出 XR 时都重置 `lastFrameTime`、性能累计（`perfLast/perfFrames/perfAccum`）与首帧日志标记，并 `pendingYaw = 0`，避免切换后首帧 dt/FPS 异常 |
| L165、L196、L210 | URL `?xrdebug=1` 时 `console.info('[ember-xr]', ...)`；默认完全静默、不输出敏感信息 |
| L255–260、L1019、L1059、L1071、L1148、L1346 | 诊断日志点：boot ok / immersive-vr supported / init 结果 / enter requested / enter resolved / enter failed / state changed / first in-xr frame processed |

其它逻辑（输入采集、`engine.update`、事件消费、HUD、VR 面板、调试钩子）未改。

### `src/render/xr.ts`（L146–163）

`WebXRDefaultExperience.CreateAsync` 增加 `disableNearInteraction: true`、`disableHandTracking: true`、`inputOptions: { doNotLoadControllerMeshes: true }`。依据：Babylon 默认会启用近交互 utility layer 与手部追踪，并在 `webXRInputSource.js` 中 `motionController.loadModel()` 从外部加载控制器 glb；本作已用程序化剑/盾挂在手柄 grip 节点上，关闭后减少 PICO 上的初始化/渲染开销与外部请求。`enterXRAsync` 仍在点击手势的同步调用栈内发起（`enterVrNow` 直接调用 `xr.enter()`，其内部首个 `await` 之前即执行 `session.requestSession`），保持用户激活。

### `src/main.ts` 以外的配置

未改 `vite.config.ts`。`build.target` 已是 `es2022`（Vite 8.4.6 默认），对 Chrome 105 只涉及语法下界（≈Chrome 94+）；对 `dist` 主 chunk 扫描后，只有两处晚于 105 的 API 引用且都被运行时守卫：`Uint8Array.fromBase64` 在 `typeof ... == 'function'` 分支内，`import.meta.resolve` 在 `import.meta.resolve ? ... : new URL(r, import.meta.url)` 三元内；未发现无保护的 Chrome 110+ API（其余 `accessor`、`/.../v` 命中为字符串字面量或误报）。

## 4. 为什么这样能让 XR 帧循环工作

1. 启动时 `engine.runRenderLoop(frame)` 把 `frame` 放进 `_activeRenderLoops`，桌面由 engine 内部 `window.requestAnimationFrame` 驱动，`scene.render()` 处于 engine 的 `_processFrame`（beginFrame/endFrame）之中。
2. 进入沉浸会话时 `runXRRenderLoop()` 换上 `customAnimationFrameRequester`（`XRSession.requestAnimationFrame`）并调用 `engine._renderLoop()`；因为 `_activeRenderLoops` 非空，engine 在每个 XR frame 后继续向 `XRSession` 排下一帧，且在此期间由 engine 绑定 XR framebuffer。
3. 每个 XR frame：`notifyObservers(xrFrame)` → `WebXRCamera._updateReferenceSpace()`（相机姿态取自头显 pose）→ `engine._renderLoop()` → `_renderFrame()` → `frame()`（`performance.now()` 取时间）→ `xr.poll()` → `scene.render()`。
4. 首帧到达后 `enterXRAsync` 的 `addOnce` 把状态切到 `IN_XR` → `xr.onStateChanged(true)`：重置时钟、显示 VR 面板、挂上双手武器、`document.body.classList.add('xr-active')`。
5. 退出会话时 `runXRRenderLoop` 的清理把 `customAnimationFrameRequester = null` 并重新 `engine._renderLoop()`，回到 `window.rAF` 驱动；`onStateChanged(false)` 恢复桌面相机/武器与 DOM 覆盖层。

## 5. 验收结果（2026-12-30，项目根 `cmd.exe /d /c`）

| 命令 | 结果 |
| --- | --- |
| `pnpm typecheck` | 通过，退出码 0（`tsc --noEmit` 无输出） |
| `pnpm test` | 通过，145/145（`tests/smoke.test.ts` 1、`tests/core-save.test.ts` 30、`tests/core-engine.test.ts` 114） |
| `pnpm build` | 通过，退出码 0，`✓ built in 370ms`；主 chunk `dist/assets/index-ByoWN9y3.js` 1,834,070 字节（仅有 >500 kB 体积提示） |
| `node scripts/browser-acceptance.mjs` | 通过，退出码 0：`PASS | checks 38/38 passed | pageErrors=0 consoleErrors=0 requestFailures=0`（Edge headless + 本机 4199 端口服务 `dist`，耗时约 51s） |

验收脚本重写了 `docs/acceptance/browser-result.json` 与截图（允许），未改 `docs/acceptance` 下已有报告文本。

## 6. 真机诊断怎么看

- 用带 `?xrdebug=1` 的链接打开（如 `https://<隧道域名>/?xrdebug=1`，可再加 `&seed=42&debug=1`）。
- PICO 浏览器开启 USB/无线调试后，在电脑 Chrome 打开 `chrome://inspect/#devices` 检查该页面控制台；或 `adb logcat | grep -i -E "ember-xr|chromium|console"`。
- 正常进入 VR 时控制台应依次出现：`[ember-xr] boot ok, engine.runRenderLoop(frame) started` → `immersive-vr supported: true` → `WebXRDefaultExperience init: true` → （点击后）`enter requested` → `enter resolved (等待首个 XR 帧切换为 IN_XR)` → `state changed in-xr` → `first in-xr frame processed Nms`。
- 卡住时看最后一条停在哪：停在 `enter requested` 说明在请求会话阶段被拒/超时；有 `enter resolved` 但没有 `state changed in-xr` 说明会话建立了但没收到 XR 帧（帧循环或浏览器合成问题）；`enter failed` 会带中文原因（已显示在 `xr-status` 与 toast）。
- 不加 `xrdebug=1` 时控制台只有错误（如 `[ember] render failed`）。

## 7. 仍未验证的限制

- 本机没有 PICO 头显：以上为代码级修复 + Babylon 源码路径核对 + 桌面回归验收，**尚未在 PICO 4 真机上复测**。需真机确认：能否越过进入阶段看到场景、手柄按键映射（扳机/握持/A/B/摇杆）、传送落点、震动、VR 面板可读性，以及 72FPS 目标帧率。
- XR 中 `scene.render()` 抛错时会停止循环并尝试退出会话，需要用户刷新页面恢复；该路径未在真机触发验证。
- 关闭控制器 glb 加载后，手柄完全依赖 `xr-standard` 的 grip/pointer 节点挂载程序化武器；若特定固件下节点引用为空，`attachXrWeapons` 会跳过挂载但不影响扳机/摇杆输入（未真机验证）。
