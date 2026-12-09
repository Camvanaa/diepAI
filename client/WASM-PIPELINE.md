# Native/WASM 渲染管线对照

参照是 `6f59094d60f98fafc14371671d3ff31ef4d75d9e`，以 `diepcustom/client/config.js` 的 SHA-512 验证二进制。函数编号、WAT 证据及离线回放见 [WASM-WORLD-NOTES.md](WASM-WORLD-NOTES.md)；浏览器用真实 WASM 的 Canvas 2D 调用与 Native 对照，而不是从半透明截图反推参数。

## 本次还原

| 阶段 | 原 Native 的偏差 | 现在的行为 |
| --- | --- | --- |
| 本地输入 | `/mix` 只复制 WebSocket 包，未传 `FrameInputContext`；本地坦克与远端实体一起走插值 | `/mix` 的 Native 只读参考客户端的本地按键和瞄准坐标，独立计算下一帧的瞄准与移动；只有参考层拥有游戏 WebSocket。两端共用触控／手柄识别；比较页把输入交给固定版本 WASM 的按键和鼠标接口。Native 首页 `/` 不依赖 WASM。 |
| 插值时钟 | 将到包时刻同时作为字段插值起点 | 按 `f403/f405/f982` 使用上一帧或上一个包刷新出的时钟，再在处理后刷新。位置仍为 100ms 线性，角度、宽高等仍走 smoothstep；半圈角差取 `-π`。到包的实际时刻仍用于 RTT 和输入发送。 |
| 相机 | 观战首帧直接到包位置；误把 FOV 和背景的滤波相同处理 | `f980`：位置从初始值按 `1 − .9^(dt/16.667ms)` 追目标；跟到新坦克时吸附位置并从 `1.3 × FOV` 接近目标。FOV 本身每帧推进 5%，不是按时间归一化。 |
| 网格、地图边缘 | CSS 单像素线在 DPR=2 变成 2 个 backing pixel；边缘直接取包 | 50×50 的不透明离屏瓦片，线宽 `1/S` 经缩放 `S` 后是一个 backing pixel；线条 alpha 取 `.1 × S × blend`（缓存按 `1/1024` 量化）。按世界原点取模定位，再绘制逐帧滤波 `(.8 × old + .2 × packet)` 的四个边缘矩形。 |
| 战斗 HUD | 描边、填充与文字各自 70% 混合，重叠处透明度不同；上一版改为整屏离屏画布 | 计分板和经验/分数条先画到不透明的上下两块离屏区域，再以 `.7` 合成；若两块在小窗口中重叠，改用单个画布，只应用一次透明度。主要文字仍按 backing pixel 栅格化和定位。 |
| 闪烁 | 受伤颜色分成 16 档，与出生闪白互斥；子实体可自行额外闪白 | `f200/f433`：同一实体树从根取得受伤时间和闪白相位；受伤 120ms 内描边和填充均先朝白、后朝红连续混合，再仅对填充叠加相间的 30% 白色。 |
| 子实体 | 父实体上下两组子件混在一起按 `zIndex` 排序 | `f200/f974`：下组按 `renderFirst`、`zIndex` 排序；`f193/f897`：上组按参考遍历顺序绘制，Native 用实体创建顺序保留该行为。删除无关实体不会打乱顺序。 |
| 半透明实体 | 以根部为中心取固定圆形范围，并把所有子件先画成不透明，导致长炮管被裁、原本透明的部件可见 | `f200/f145`：按整个子树的世界坐标包围盒绘制；先对主体和下层子件分组，嵌套子件保留自身透明度，上层子件在合成后独立绘制。按嵌套层级复用画布，普通实体只清除和合成用到的矩形。 |
| 世界名字、分数 | 固定 CSS 字号、粗体和位置下限；只处理有名字的普通根实体 | `f804/f24`：先画分数、再画名字，按实体尺寸、backing 分辨率和世界缩放绘制 Ubuntu 位图；视口内外每帧分别趋近 `1` 和 `0`，不乘出生淡入。含上层子件、`renderFirst`、高亮、无名分数和隐藏分数的场景均纳入回放。 |
| 世界血条 | 固定 CSS 线宽下限；矩形按长度计算纵向偏移；本地血条随主体半透明，隐血标志继续淡出 | `f807`：圆头 16/10 个世界单位，矩形按 `宽度 + 25` 下移；自机忽略主体透明度，隐血标志立即不画。真实伤害仍显示，回血到满后按 300ms 淡出；满血升级不因等值字段重发重新开条。原始 HP 始终带一位小数。 |
| 形状和描边 | 圆弧随实体旋转；多边形边缘的精度与参照不同；忽略极细描边及极小实体 | `f200`：圆弧轴对齐；多边形采用 f32 顶点、半径、变换基和位置，仍使用单个 Canvas 变换。所有正描边和正半径保留。不复刻零描边重涂上一个实体的路径泄漏，也不画反转后的内圆。 |
| 小地图 | 逐项应用 `.7`；把多队标记近似为矩形和圆点 | `f973`：按 backing 分辨率换算 175 单位方框、20 单位边距和 3% 描边；方向三角形随本地坦克更新。把标记的完整形状按两轴比例画进一张无描边、不乘实体透明度的位图；位置、形状、地图或配色不变时复用。底板、标记、指针、边框和标签在同一 HUD 组里；初始大厅不显示地图框。 |
| 大厅、死亡页 | 大标题、额外 Play 按钮、粗体表格偏离参考 | 采用参照的背景遮罩、昵称框、文字和模式按钮外观；保留 DOM 表单、键盘与输入法。比较页同步 WASM 正在键入的昵称。死亡页显示分栏分数、等级和生存时间，保留 Enter 继续。 |
| 升级 | 属性条和坦克卡片逐项混合；禁用的属性留下空行，10 点上限仍用 7 格的宽度 | 属性条并入 `.7` 基础 HUD；只从底部排可加点的行，不重编号快捷键。条长为 `24 × 上限 + 30`，格宽 20、间距 4；Smasher 四行都是 270 单位。数字提示跟随最高一行和最宽条。坦克卡片进独立 `.9` 小画布，缓存底板和预览图；升级结果仍由服务端决定。 |
| 界面过渡 | 连接、入场、死亡与返回瞬切；旧的换车过渡会把两组升级卡叠在一起，后来的原地替换又丢了下一组进入动画 | `f450/f973`：昵称输入框和 Canvas 一起移动，模式栏原地渐隐，死亡/连接有 500ms 画面交接。新卡组在换车确认后重新滑入，沿用 `f451` 的 `.9^(dt/16.667ms)` 剩余位移曲线，但只画一组、整组平移，不复刻旧卡重叠和列间挤压。属性面板按 `f964` 使用 `.95`（按住 M 时 `.85`）和 400 单位行程，并在 backing 坐标中截断。离场卡不可点击，独立 Native 的减少动态效果设置关闭卡片／属性面板位移与预览旋转。 |
| 通知 | 固定大小、独立混合；同 ID 就地改写，导致提示跳动 | `f973`：在 `.7` HUD 内按顺序绘制，字和底板按 300ms smoothstep 缩放淡入/淡出；同 ID 的旧条目先淡出，新条目追加。静态文字缓存，变化字号共用暂存位图。 |
| 坦克预览 | 128×128 统一图，二次缩放，错误套用实战描边 | `f145/f230/f451`：按实际边界和 backing 比例裁切，以预览固定 7.5 线宽绘制；计分板、卡片和死亡图使用各自比例和锚点，卡片以 1/3 rad/s 旋转。首次绘制或配置变化才生成位图。 |

本地预测只影响立即可知的画面（瞄准、转动、移动、UI 悬停等）；碰撞、生成弹丸、伤害、升级结果仍以服务端状态为准。没有用 WASM 输出的坦克坐标或角度覆盖 Native 渲染结果。

## 验证与剩余差异

- [`test/render-entity.test.mjs`](test/render-entity.test.mjs) 对比固定时钟下的 WASM `f200` Canvas 轨迹：6 帧闪烁、5 帧层次顺序，以及嵌套半透明的绘制次序、alpha 和 blit 边界。透明度夹具包含 `.99` 和 `0` 的主体、长炮管和旋转梯形。`test/fixtures/` 保留原始 WASM 回放包；Native 测试重建相同场景，不拿参考包当作定制服务器协议。`node client/test/replay-wasm-entities.mjs /path/to/reference.wasm` 可用通过 SHA-512 校验的本地二进制重跑全部夹具，无需联网。
- [`test/render-overlays.test.mjs`](test/render-overlays.test.mjs) 对比 7 帧 `f804/f807` 调用：DPR 1/2 的文字位图源尺寸、落点、颜色、描边和 alpha，血条路径/线宽以及整个绘制顺序。离线两端使用相同的模拟字宽，不声称真实字体逐像素一致。动态数字的 30 帧夹具原需新增 60 个文字缓存项，改为一个复用画布、不新增稳定文字缓存项；Chrome 验证暂存与缓存路径的像素相同。
- [形状对照](WASM-SHAPE-DETAILS.md) 分别记录 Canvas 调用和 Chrome 像素对照。普通圆的 `80×80` 局部在 1920×1080、1536×864 两种 backing 尺寸，去除旋转后偏差从 171→2、160→0 个像素；普通方形的局部差异随 f32 路径从 116→0、80→0。都不能推广成整帧结论。
- [`test/mix-input.playwright.js`](test/mix-input.playwright.js)：在叠加和 Native 单层对比视图发送真实鼠标事件，阻断 WASM 出包，并在输入后的首个 Native 绘制中读取炮管矩形变换。键盘 D 的按下、释放和焦点移出 iframe 均验证首帧响应；C/E 状态同步。服务端位置未变，只有一条游戏 WebSocket。独立 Native 另外验证了坦克丢失、模拟手柄采样/断开和输入法确认键。
- [`test/mix-render.playwright.js`](test/mix-render.playwright.js)：本地沙盒 1280×720，DPR 1 和 2，核对网格比例/笔宽、五条 HUD 固定笔划、小地图边框和指针、标签栅格尺寸与位置，以及 `.7` HUD 合成。红蓝测试画面从浏览器合成后读出 `[128,1,128,255]`，容许 1 个色阶的合成舍入误差。用 `?trace` 展开记录；只允许 loopback，代理启动方式见 `dev-proxy.mjs`。
- [`test/mix-ui.playwright.js`](test/mix-ui.playwright.js)：DPR 1/2 检查昵称框（允许 1 CSS px）、大厅／升级／死亡页的 20 个指定位图标签（字号与源尺寸一致，锚点允许 2 backing px）、属性条端点及透明度。五张升级卡的合成面积不到参考整屏菜单层的 8%。检查昵称同步、Ignore／左上角恢复、死亡和 Enter 返回；只有参考 WASM 保留 Changelog。
- [`test/mix-minimap.playwright.js`](test/mix-minimap.playwright.js)：真实四队房间的四个基地标记位图（116×116、233×233）与 WASM 逐像素一致；两端初始大厅都隐藏地图。Native 静置 15 帧绘制标记路径 0 次。[`test/render-minimap.test.mjs`](test/render-minimap.test.mjs) 再检查旋转矩形、椭圆投影、更新和清除。
- 协议回归及 `node client/test/e2e-chrome.mjs` 覆盖联机、升级、死亡复生、延迟抖动和独立 Native 无 WASM、无外域请求。Chrome 在 DPR 1/2 采样嵌套 alpha、透明主体上方部件、长炮管尖端、缓冲区缩小时的残影；全尺寸与裁剪 HUD 在六组窗口/DPR/行数（含七条通知）中逐像素一致。1280×720 无通知的单人场景 HUD 合成面积从 921,600 降到 288,000 backing pixels（DPR 1），DPR 2 从 3,686,400 降到 1,141,760；这不是 FPS 增幅。
- [`test/mix-transitions.playwright.js`](test/mix-transitions.playwright.js)：DPR 1/2 逐帧对照连接、入场、死亡及返回的遮罩、标签和输入轨迹。[独立版升级回归](test/native-upgrades.playwright.js)连续点击三次换车，检查每一组重新进入、整列间距不变、首帧没有旧卡重叠，以及退出中的卡片不能点击；减少动态效果不做位移。
- [`test/mix-upgrades.playwright.js`](test/mix-upgrades.playwright.js)：固定真实沙盒包和帧时钟，对照属性面板的进入端点、Smasher 四行的端点/270 单位条长、原始快捷键和 `x33` 锚点。分别核对两种 DPR 的下一组卡片归一化轨迹，不将其等同于参考的独立列位置。用实际 `[8]` 花费三个移动速度点，前两格内部共 928／4484 个通道样本允许 1 色阶舍入；矩形改用路径填充后，DPR 2 的 12 个超差通道也消失。没有据此声称整个属性面板或整帧逐像素相同。
- [`test/mix-notifications.playwright.js`](test/mix-notifications.playwright.js)：DPR 1/2 共 20 个时点，核对通知字形尺寸、位置、堆叠、颜色、两层 alpha、同 ID 换条和永久条。分开扣除原客户端自己的广告拦截提示，Native 不添加这条本地提示。
- [`test/ffa-achievements.playwright.js`](test/ffa-achievements.playwright.js)：用本地 FFA 实际计分事件验证同一成就的四个匹配包只生成一条提示且不刷新时间，新成就仍显示，刷新页面后不会重播。计数型成就按元数据阈值累计，同包重复计数不丢；见协议测试。普通通知仍使用原有同 ID 换条规则。
- [`test/mix-previews.playwright.js`](test/mix-previews.playwright.js)：Tank 计分板、五张基础升级卡和 Trapper 死亡图的源位图在 DPR 1/2 都逐像素一致；同时核对旋转速度和落点。五张卡的位图面积从 81,920 像素降到 7,312（DPR 1）／29,248（DPR 2），采样的八个稳态帧内预览主体重绘 0 次。未将位图面积换算为 FPS。
- 尚未达到全帧逐像素相等：未穷举全部自定义坦克、模式切换和像素舍入。单独对比 13 帧带／不带 `isCachable` 标志的星形时均为直接绘制，没有追加世界实体位图缓存。

### 生命值与状态反馈

- [x] [七次满血升级回放](test/fixtures/full-health-upgrades.mjs)在两种 backing 尺寸复现固定 WASM 的误亮：第 7 帧单独重发相同 HP 后，血条会提前出现。Native 在真正受伤之前不画，并保留回血后的淡出。没有修改参考二进制。
- [x] [Live Tanks 沙盒服务端](../bot/game/tank-mechanics.cjs)为中毒目标添加一个荧光绿子实体，不碰撞、不上小地图。叠毒共享同一个环；最后一层到期或目标死亡时移除。毒伤不占用直接命中的受击闪烁，伤害、击杀和归属仍走原路径。
- [x] Native 的绿／黄／深灰血条分别表示预计保住的血、已有毒层将扣的血和已经损失的血。服务端汇总未结算毒伤，用非物理毒环的负 `pushFactor` 随同一快照同步。估算使用当前减伤，不预测之后的命中、叠毒或回血。固定 WASM 仍只画绿环和原血条；旧服务端的正 `pushFactor` 不会触发黄段。[浏览器夹具](test/mix-poison.playwright.js)检查三段像素、叠毒金额、直接命中、到期、致死和重生。黄段需要客户端和服务端一起更新。

### 移动端与手柄

- [x] **触屏：** 左侧拖动移动，右侧拖动瞄准、按住开火；可双指同时操作。点击房间、昵称、属性和换车卡片；Play／Continue 可触屏操作。页面适配横竖屏、安全区和键盘缩小后的可视区域，不禁用页面缩放。抬手、触摸取消、旋转、失焦或切后台清掉按住的输入。
- [x] **标准映射手柄：** 左摇杆移动、右摇杆瞄准、RT 主火、LT 副火，支持摇杆死区和扳机回差。Start 入场／继续；摇杆或方向键移动菜单指针，A 选择，战斗中用 Y 打开菜单、B 或 Y 退出。重连或切换输入方式后，摇杆和按键需先回中／松开，以免继承上一段操作。
- [x] **本地对照：** [浏览器回归](test/input-devices.playwright.js)使用两指触控事件和模拟标准手柄验证 `/` 与 `/mix/`。比较页三种构图不改变输入归属，本地输入不用等服务器回包；分层测试同时检查独立 Native 无 WASM、比较页仅一条游戏 WebSocket。
- [x] **C/E 失焦继续：** 失焦／切后台释放 WASD、鼠标、U/M 和触屏的按住状态，但保留 C 自动旋转和 E 自动开火。连接仍收到 Update 时，即使 RAF 停止也继续自动输入；C 按参考的时钟偏移计角，不累加渲染帧时长。返回后按 C/E 可关闭，死亡与重新连接清掉开关；死亡后还发送全释放输入，避免仅清了画面开关却留下服务端的开火位。控制台和手柄菜单仍暂停开火，不承诺后台帧率。[回归](test/input-focus.playwright.js)覆盖真实 iframe 失焦、暂停 RAF、输入包的开火/瞄准及真实死亡包；[快速单测](test/render-entity.test.mjs)锁定无渲染帧时的自动旋转和重新连接重置。原 `/static/` 未改。
- [ ] **真机验收：** iOS Safari、Android Chrome 分别测试横竖屏、刘海、软键盘和切后台；用 USB 和蓝牙各验证一次手柄进房、战斗、升级、复活与热插拔。当前 Chrome 模拟／自动化结果不能替代这些验收。

## 本地复现

在仓库根目录准备 Node 22、`npm ci` 依赖及项目既有的 `diepcustom/` 引擎检出（`fabf3af`，不在此仓库内）。联机测试需要 `bot/out/server.js`（`node bot/build.mjs` 构建）。

```bash
node client/build.mjs                  # 仅构建 Native 时用 --native-only
node --test client/test/render-{entity,overlays,minimap}.test.mjs client/test/protocol.test.mjs
node client/test/e2e-chrome.mjs /tmp/opencode/diep-native-shots  # 本机 Google Chrome
```

对照测试需另开本地沙盒和代理（在两个终端运行）：

```bash
(cd diepcustom && HOST=127.0.0.1 PORT=18194 BOT_DUEL_ROOMS=0 BOT_RECORD='' node ../bot/out/server.js)
node client/dev-proxy.mjs 18184 18194
```

打开 `http://127.0.0.1:18184/mix/` 后，将 `test/mix-{input,render,ui,upgrades,transitions,notifications,previews}.playwright.js`、`test/input-focus.playwright.js` 和 `test/native-upgrades.playwright.js` 中的异步函数分别交给 Playwright 的 `page`。四队回放用 `node client/test/serve-teams.mjs 18196` 和 `node client/dev-proxy.mjs 18186 18196`，在 `http://127.0.0.1:18186/mix/` 执行 `test/mix-minimap.playwright.js`。静态发布由 `tools/deploy-game.sh mix` 和 `tools/deploy-game.sh native` 分开处理，不重启游戏；Git 推送不等同于静态发布。

`test/input-devices.playwright.js` 也从本地 `/mix/` 运行，它创建独立的 `/` 和 `/mix/` 上下文。掉帧／减少动态效果的毒伤对照使用 `node tools/build-live-tanks.mjs "$BASE_SERVER_JS" "$TEST_SERVER_JS"` 构建，然后在两个终端运行 `node client/test/serve-poison.mjs "$TEST_SERVER_JS" "$V5_POLICY" 18199` 和 `node client/dev-proxy.mjs 18189 18199`；打开 `http://127.0.0.1:18189/mix/` 后执行 `test/mix-poison.playwright.js`。确定性命中夹具只存在于这个 loopback 测试进程。

## Native 首页发布检查

- IP 入口配置在 [`deploy/diep-game-ip.nginx`](../deploy/diep-game-ip.nginx)：`/` 是纯 Native 首页，默认显示 `?perf=1` 的统计，`?perf=0` 可关。`/static/` 保留原 WASM 渲染和游戏逻辑，`/mix/` 仍只开一条游戏连接，默认不显示 Native 性能统计。三处 HTML 标题使用 `diepAI`，对照层保留原文案以便比对。`/native` 和 `/wasm`（含尾斜杠）不再提供独立入口。
- Native 按 Home 打开控制台。命令结果（含 `bot_model` 多行列表）只进日志；击杀、回合、排队等游戏通知照常。用 [`test/native-console.playwright.js`](test/native-console.playwright.js) 检查日志与滚动；Headless Chromium 启动参数需保留浏览器滚动条（`ignoreDefaultArgs: ['--hide-scrollbars']`）才能拖滑块。
- 局内聊天不走控制台或游戏通知。在 loopback 的 Native 首页执行 [`test/native-chat.playwright.js`](test/native-chat.playwright.js)，检查双客户端收发、房间隔离、中文输入法确认键、打字时的输入包和触屏布局。用不带聊天的后端并加 `?legacy=1` 验证聊天入口隐藏。协议与限流单测：`node --test client/test/room-chat.test.mjs`。
- 部署前从当前上海服务端的校验包构建毒伤更新，见 [线上车型发布说明](../LIVE-TANKS.md#构建与回滚)。先备份服务端、Native／Mix 静态文件和现行 Nginx 配置。把首页文件装到 `/opt/diep-game/native-home`；游戏在空房窗口重启并通过健康检查后再切路由。发布后验证 `/`、`/static/` 和 `/mix/` 能连入游戏；对照房间、车型和模型不变。回滚一起恢复原文件和原路由。

## 上海服发布（2026-12-07）

- 首次反馈发布更新了 `/mix/` 和当时的 `/native/`，前端 `app.js` SHA-256 为 `5adc0aee0aeaee8e25348be4bbe92b3d750bb7b25fdf9ee8e6d5cea3d5faaa5a`。12 个静态文件的公网哈希全部核对；Chrome 验证两页与根站均能连入沙盒大厅，`/mix/` 切换三种画面仍只有一条连接。
- 北京时间 15:52 发布中毒反馈服务端 `75afa50b1e5000fe7283c96128b24e3c6f7427520f17feaa4fe7c4ab85822bb2`。使用 `tools/build-live-tanks.mjs LIVE_SERVER_JS OUTPUT_SERVER_JS --poison-only` 构建，未发布独立的沙盒限定车型修订。六个房间、72 个车型定义、模型和根站客户端未变，公网调色板新增 `#95ff2e`。用同一服务端产物和线上加载器在回环验证了毒环、叠毒、正常受击、到期和重生。
- `/opt/diep-game/releases/feedback-75afa50b1e50/previous/` 保留原服务端和两套静态文件及校验清单。仅更新上海服，EU 未调整；手机与实体手柄真机验收仍待完成。
