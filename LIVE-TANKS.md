# 线上车型与 1v1 观战交接（2026-12-06）

> 当前开发版新增 `4v4` 练习房，与 `sandbox` 共用扩展升级树，需按等级升级。下方早期上线记录中的“仅沙盒”描述沿用当时范围。管理面板仍仅限沙盒。所有原生模式均可在对局中按 T 切换战绩面板。

此次只更新上海和欧服。车型来自 [Camvanaa/diepcustom `8c554ab`](https://github.com/Camvanaa/diepcustom/tree/8c554ab4fbb0a65992b68c73502094f6f594e096)。**不移植快照的全局数值公式、物理、地图或模式。** 下表为两服当前行为。

| 范围 | 改动 |
|---|---|
| 新车型 | ID 56–73，共 18 辆，仅 `sandbox` 可用。17 辆在沙盒升级树里；Pounder 不接树，可在沙盒用 `bot_me`、`game_set_tank` 或 H 选择。FFA、普通 1v1 和 Spec 1v1 保留旧升级树。Shotgun、Flame Thrower 的原特殊版不变。 |
| Overtrapper (33) | 基础血量 50 → 72；两炮无人机各 1 → 2，可手控；无人机伤害系数 0.70 → 0.72、血量系数 1.4 → 2。陷阱炮不变。 |
| Auto Smasher (50) | 基础血量 50 → 120，移速系数 1.15，受到的击退为 0.8 倍。换双自动炮，装填和弹速加点上限 10 → 0，其余加点上限不变。 |
| 观战 | 普通 1v1 和上海 Spec 1v1：观战端看到真人一侧是蓝色，AI 仍是红色。只改发给观战端的颜色，不改队伍、视野、碰撞或参赛者视角。具有专用颜色的弹种保留颜色。 |

新车的自动炮、火箭无人机、分裂、毒伤和减速沿用本机引擎的碰撞和加点机制。Cell 用左键发出分裂体；快照写的 H 并未连到分裂，本地继续保留 H 的原权限规则。场内部件由服务端同步；升级菜单的 Auto Smasher 双炮、Mega Smasher 护甲和 Cell 外壳由 [`bot/client/tank-previews.js`](bot/client/tank-previews.js) 绘制。

## 沙盒限定（2026-12-07 已上线）

- 对照上游基线 `fabf3af` 和当时的线上包 `07c29444`：1v1 允许表由旧升级树生成，但首发让它读到了扩展后的全局表。现在仅对 `gamemode === "sandbox"` 使用新分支，不能用 Sandbox 基类判断（1v1 也继承它）。服务端在升级和各个换车入口执行同一限制。
- `/api/tanks` 仍保留 72 个车型定义，避免改变客户端升级包的编码。公共 `upgrades` 恢复旧树；客户端只在实际连接沙盒时采用 `sandboxUpgrades` 并显示 `sandboxOnly` 车型。
- 发布此修订需配套替换 `server.js` 和根站 `client/loader.js`；有部署 Native 或 `/mix` 的站点同时重建对应前端。只换后端能限制选车，但旧客户端看不到沙盒的新升级卡片。`diepcustom/` 的加载器改动保存在 [`patches/diepcustom-local.diff`](patches/diepcustom-local.diff)。
- 本地验证：`node tools/live-tank-modes-check.mjs SERVER_JS DEFAULT_DPOL SPEC_DPOL`。使用回环测试服检验沙盒、FFA、普通 1v1 和 Spec 1v1 的车型数据及真实换车行为，不会运行胜率评估或训练。另用 Chrome 确认 WASM 和 Native 都会在大厅切换房间后更新升级菜单：沙盒显示 Glacier，1v1 不显示，旧车型 Overseer 在两边正常显示。
- 发布：北京时间 15:53:48 欧服（`sandbox-tanks-00d0317995b4`）、15:56:54 上海服（`sandbox-tanks-f81df591ea5b`）。两服均在空服时只替换 `app/server.js` 和 `app/client/loader.js`。上海把沙盒限定叠加到毒伤反馈包 `75afa50b1e50`，现有 Native 和 `/mix` 已包含沙盒选车逻辑，未覆盖触屏前端。两服公网房间列表、车型数据及加载器校验通过，默认模型与信念权重不变。
- 回滚：在对应主机的 `/opt/diep-game/releases/<发布名>/previous/` 备份中核对哈希，空服时成对原子换回 `app/server.js` 和 `app/client/loader.js`，再重启 `diep-game`。上海回滚到 `75afa50b1e50`，保留此前的毒伤反馈与触屏更新。

## 怎样修改坦克数值

在 [SandboxTankDefinitions.json](bot/game/SandboxTankDefinitions.json) 里搜索车名，例如 `"name": "Flame Thrower"`。这里按 ID 排列了 56–77 共 22 辆沙盒车，字段顺序与原版坦克表一致。`/api/tanks` 现在共返回 76 辆车。升级指令的编码取决于车型总数，更新后需刷新已打开的游戏页面。

| 想修改的内容 | 对应字段或文件 |
| --- | --- |
| 车体 | `speed` 是移速，`maxHealth` 是基础血量，`absorbtionFactor` 是受到的击退系数。 |
| 每根炮管 | `barrels` 按炮管逐根列出。`angle` 用弧度表示，`reload` 控制装填间隔，`fireInput` 的 128 对应右键，4096 对应 F 键。 |
| 弹药 | 每根炮管的 `bullet` 单独配置。`health` 是基础穿透系数，`damage` 是伤害系数，`speed` 是弹速系数。`absorbtionFactor` 控制弹药受到的击退，`pushScale` 单独控制对外推力，省略时沿用 `absorbtionFactor`。要同时调整喷火器的两个炮口，需修改两处 `bullet`。 |
| 灼烧 | `burnInterval`、`burnDuration`、`burnPerPoint` 分别控制结算间隔、初始时长、每点增加的时长。每秒 25 个游戏刻，12.5 刻是 0.5 秒，18.75 刻是 0.75 秒。 |
| 配点面板 | `stats` 中的 `name` 是显示名，`max` 是加点上限。引擎按位置读取属性，修改名称时保留原顺序。 |
| 原版车调整和沙盒升级路线 | 在 [tank-pack.cjs](bot/game/tank-pack.cjs) 里搜索车名。 |
| 特殊技能 | [tank-mechanics.cjs](bot/game/tank-mechanics.cjs) 定义叠弹、自动炮、灼烧和三角弹药等机制。[cloak.ts](shared/cloak.ts) 定义主动隐身。[smasher-skills.cjs](bot/game/smasher-skills.cjs) 处理 Spike 加速、Mega Smasher 护盾和 Landmine 预警。 |

## 当前沙盒平衡改动

- 所有玩家车型的基础最大血量增加 50，等级与配点加成不变。普通车为 100，Overtrapper 和大多数沙盒车为 122，Auto Smasher 和 Cell 为 170，Mega Smasher 为 230。沙盒 JSON 已含这 50 点，原版车在 `tank-pack.cjs` 中统一增加。
- Triplet 子弹生命系数为 0.8，Penta Shot 和 Triple Twin 为 0.9，三者伤害系数均为 0.65。Spread Shot 的装填间隔系数从 2 降至 1.75。
- Slit Shot（ID 77）在沙盒中由 45 级 Triple Shot 升级。中炮和最外侧双炮交替发射大弹（穿透 0.9、伤害 0.55、弹速 1、装填间隔系数 1）。左右各有两根小炮，分侧成对发射 Gunner 小弹（穿透 0.45、伤害 0.5、弹速 1.1、受击退 0.6、装填间隔系数 1.75）。
- Octo Tank 八根炮管的子弹伤害系数均为 0.7。Quad Tank 和 Fortress 各有四根普通子弹炮管，伤害系数均为 0.85。Fortress 的四根陷阱炮管保留 0.7 的伤害系数。
- Streamliner 弹速系数为 1.25，后坐力为 0.25。Fortress 的四根子弹炮管从 95 缩短至 85.5，陷阱炮管不变。
- Sniper、Assassin、Stalker、Ranger 和 Hunter 弹速系数均为 1.6。前三者的子弹受击退系数为 0.3，Ranger 为 0.15，Ranger 的视野系数为 0.6。
- Gunner 和 Auto Gunner 的四根主炮子弹受击退系数为 0.6，Auto Gunner 顶炮不变。Fast Gunner 弹速系数为 1.8，子弹受击退系数为 0.5，装填间隔系数从 1.2 降到 0.8，装填速率提高 50%。
- Tri-Angle、Booster、Fighter、Auto Tri-Angle、Bomber、Falcon 和 Harasser 的主炮后坐力均为 0。Fighter 两门侧炮与主炮装填间隔相同。Booster 最外侧两门尾炮的后坐力从 0.2 提高到 0.5，内侧两门保持 2.5。
- Harasser（ID 76）在沙盒中由 45 级 Tri-Angle 升级。左键或 E 开火，两侧各有一门蜂群炮。蜂群自主追敌，主炮可独立瞄准。每门侧炮的射速是 Battleship 单门炮的 1/2，`reload` 为 2，`wholeReloadCycles` 让每次发射间隔等于两轮完整的装填时间。蜂群穿透系数为 0.45、伤害系数为 0.15，寿命取 Battleship 的 3/4，即 66 刻（2.64 秒）。速度、弹体大小和索敌半径与 Battleship 相同。

- Viper（ID 71）和 Glacier（ID 73）移到 Assassin 的 45 级升级分支。Sniper 先升到 Assassin，再选择 Ranger、Stalker、Viper 或 Glacier。Viper 的子弹伤害配点显示为 `Poison Concentration`，数值不变。
- Predator 单击右键固定视野，再次单击后 Native 客户端平滑回到坦克视角。F 切换三连发（默认，弹速 1.6 倍）和重击（三发同时从同一炮口射出，弹速 1.4 倍）。三连发装填速率提高 15%，装填间隔为原来的 `1 / 1.15`，重击装填速率不变。切换时保留当前齐射的装填进度和速率，新模式从下一轮生效。
- Stalker 单击右键、Manager 按 F 后，均在 1.5 秒内渐隐，从开启起本体减速 30%，最多持续 20 秒（含渐隐）。Stalker 破隐后以正常移速的 75% 移动 8 秒，Manager 破隐后立即恢复正常移速。Landmine 仍用 2 秒渐隐。
- Manager 开启隐身后生成第 6 架新无人机时提前破隐。破隐后冷却 30 秒。无人机上限为 6 架，已有无人机不计入，满编时隐身倒计时继续。无人机从出生时完全隐形到完全显形需要 2 秒。出生后首秒或本体隐身期间（含渐隐），无人机移速为 1.2 倍，两种加速不叠加。
- Annihilator 主炮的穿透系数从 2 提高到 2.6，伤害系数从 3 提高到 3.9，均提高 30%。
- Hybrid 主炮弹速系数从 0.7 提高到 0.77。无人机索敌半径在普通无人机的 990 基础上增加 50%，达到 1485。无人机速度系数仍与 Overlord 相同，为 0.8。
- Necromancer 的方块无人机速度系数为 0.77。两根炮管共用 22 个基础名额，装填栏（Drone Count）每加 1 点增加 3 个名额，满 7 点可收编 43 架。
- Overtrapper 的两侧炮管分别提供 4 架可手控无人机和 4 架自主行动的无人机，共 8 架。无人机速度系数与 Overlord 相同，为 0.8，陷阱弹速保持不变。
- Plaguebringer（ID 72）保留 7 架母机上限。右键单击将当前的方形母机固定在原地，两种无人机都不再右键扩散。长按右键不会固定之后补充的母机，需要再次单击。
- 本体的三根炮管装填系数从 9 调到 18，母机生成速率减半。每架母机的四个炮口长宽各缩小 10%，毒无人机尺寸不变。子炮口装填系数从 0.25 调到 1，发射速率降至原来的 25%。不加装填时，本体每根炮管两次发射间隔为 10.8 秒，母机每个炮口为 0.6 秒。
- 只有固定的母机能发射毒无人机。按住左键或开启 E 自动开火时，母机四边的炮口各发射 4 架，共 16 架。停火会暂停发射，重新开火继续使用剩余额度。已发射的毒无人机被击毁后不补发。每架母机独立计数，发满 16 架且全部被击毁后自毁。
- 开火时，未固定的母机和毒无人机飞向鼠标。停火后自动追敌。毒无人机没有寿命限制，母机被击毁后仍可作战，玩家换车或阵亡时清除。速度系数为 0.8，毒伤系数从 0.00075 翻倍至 0.0015。毒无人机对外的击退系数和自身受击退系数均为 1。耐久系数 2、直伤系数 0.01 和基础中毒时长 30 刻保持不变。子炮口配置见 [tank-mechanics.cjs](bot/game/tank-mechanics.cjs) 中的 `poisonLauncher`。
- Flame Thrower（ID 61）两个炮口的 `rangeFactor` 从 1.5 降至 1.2，射程比上一版缩短 20%，初速和火焰寿命保持不变。直伤倍率随离开炮口的距离线性衰减，计算公式为 `1 − 0.75 × 距离 / 最大射程`，半程为 62.5%，最低为 25%。
- 原子弹穿透栏改名为 `Flame Duration`，最多加 7 点。火焰弹的基础穿透系数为 1，实际耐久为 `2 + 1.5 × Flame Duration 点数`，满点 12.5。火焰在碰撞中耗尽耐久时，实际直伤会按碰撞比例降低。灼烧持续 `0.5 + 0.75 × Flame Duration 点数` 秒，满点 5.75 秒。Reload 只影响射速。
- 灼烧每 0.5 秒造成 `(7 + 3 × 火焰伤害点数) × 0.2` 伤害，满点单次 5.6，不随距离衰减。再次命中只刷新持续时间，不叠加伤害，也不推迟下一次扣血。扩散方块大小不一，最大为点燃目标的火焰弹的 80%。无队伍时沿用橙色，有队伍时使用发射者的队伍颜色。
- Star 保留 Triassassin 的 ID 74 和升级路线。基础移速为 1 倍，受到的击退为 0.8 倍，本体碰撞半径和底座缩小 15%，三种轨道半径保持不变。三层五边形底座等大，与 Smasher 同色。由慢到快每个游戏刻分别旋转 0.05、0.10、0.15 弧度。
- Landmine、Auto Smasher、Cell 的基础移速为 1.15 倍。它们和 Spike 受到的击退都是 0.8 倍，撞退别人的力度不变。
- Landmine 开启隐身时，自己看到的车身和底座在 2 秒内平滑渐隐至 25% 不透明度。敌人在 600 单位内能看到半透明整车，距离越近越清晰，渐隐结束后的不透明度为 `35% × (1 − 距离 / 600)`。600 单位及以外看不到隐身后的整车。
- 渐隐开始时，720 单位内的敌人头顶会出现迷你 Landmine 预警标志。能看到该敌人的其他玩家也能看到标志。多辆 Landmine 同时靠近时只显示一个，按最近一辆的距离决定亮度，越近越清晰。
- Spike（ID 51）常规移速 1.1 倍。按住右键消耗血条上方的红色能量，移速提高 30%，碰撞伤害翻倍。四层底座以原始转速 0.17 弧度/刻为基准，常态为 75%（0.1275 弧度/刻），加速时为 150%（0.255 弧度/刻）。松开或耗尽时恢复常态。原装填栏改为 Acceleration，最多 10 点，满能量持续 `1 + 0.25 × 点数` 秒，按每秒 25 刻取最接近的整刻。
- 停止加速后立即按每秒 4% 的总能量恢复，耗尽也没有冷却，从空到满需要 25 秒。生命恢复加点不影响充能。耗尽后须松开再按才能再次加速。
- Mega Smasher（ID 56）基础移速 1.1 倍，受击退 0.1 倍。换成该车型 15 秒后首次获得护盾，之后每 15 秒增加最大生命值的 `(8 + 3 × 生命恢复点数)%`，单次最多 38%。剩余护盾叠加，最多等于最大生命值。浅蓝条与 Spike 红条位置相同。每次新增护盾立即生效，Native 客户端的护盾条在 0.25 秒内平滑增长。受击时立即扣除护盾，超出部分扣生命值。
- Cell（ID 64）左键放出首个子实体。按住左键或开启 E 时，所有子实体跟随鼠标，停火后自动追敌。单击右键可让尚能分裂的子实体提前分裂一级，长按不会重复触发。被击毁时仍会自动分裂，每个分支最多分裂两次，场上最多 4 个子实体。每次从本体发出的首个子实体以自身上限的 30% 生命值出生。主动分裂和被击毁后分裂产生的子实体均以各自的满血出生。子实体从同一点沿瞄准方向的左右两侧平滑分开，取消随机偏移和向前弹射。侧移持续 5 刻。按住左键或开启 E 时，两者的中心从分裂后第一刻起按子实体的正常移速跟随鼠标，每刻更新方向，到达鼠标位置后停下。连续分裂会保留上一轮未完成的侧移。两轮单侧位移分别为新子实体半径的 2.2 和 1.55 倍，再乘以 0.9。Native 客户端的分裂动画持续 0.24 秒，满血时也显示独立血条。
- Native 客户端按 **N** 立即解除本车自动炮和无人机的锁定，暂停自动索敌，再按一次恢复。暂停时显示 `Auto Target: OFF (N)`，仍可使用原有手动控制、驱散和无人机生产功能。聊天和切换窗口时保留设置，阵亡或重新连接后恢复自动索敌。
- 仅 Auto 3 和 Auto 5 以车身为中心，在边长等于水平视野全宽（1920 ÷ FOV）的正方形内索敌。其他自动炮保留半径 1870 的圆形范围。所有自动炮的预判都会考虑目标移动、炮口位置、发射延迟、弹速和初始冲量的衰减。Auto 3 和 Auto 5 的炮管长度从 55 增至 60.5，弹速系数改为 1.25。无人机仍按圆形索敌，普通无人机的半径从 900 提高到 990，Battleship 蜂群从 2000 提高到 2200，Tyrant 火箭无人机和 Cell 子实体的基础半径从 1250 提高到 1375，仍随本体等比例缩放。射界不变，优先锁定可见的敌方玩家。目标开启隐身时立即脱锁，渐隐期间和 Landmine 近距离半透明时也无法自动锁定。无人机会根据目标速度和自身惯性预判拦截点，手动控制和驱散仍然优先。
- Star 初始可收编 1 架三角形，每加 1 点生命恢复增加 1 个名额，最多 11 架。装填不再占用加点项。三角形弹药半径增大 10%，为原野生三角形的 55%，收编时在 0.32 秒内缩至该尺寸。弹药受到的击退为 0.5 倍，对外推力与普通三角形相同。左键展开后的轨道半径增大 10%，默认和右键收拢半径不变。
- Auto Smasher 的两根炮管共用一个自动炮塔，始终平行转动并瞄准同一目标。两个炮口保留各自的伤害与开火间隔。
- Falcon 的狙击主炮由右键控制，左键和 E 自动开火只控制尾炮。Native 客户端用 F 发射 Tyrant 的火箭无人机，普通无人机仍会自动补充。
- Skimmer（ID 54）和 Rocketeer（ID 55）的主炮装填系数均为 3.5。Skimmer 的母弹和子弹半径各增大 15%，母弹穿透系数为 4，子弹伤害系数为 0.6、穿透系数为 0.4。Rocketeer 的母弹穿透系数为 8。
- Glider（ID 75）在沙盒中由 45 级 Destroyer 升级。主炮装填系数为 4，后坐力为 3。母弹穿透系数为 4、伤害系数为 1、速度系数为 0.5，寿命 4 秒。母弹的两根尾炮向正后方左右各偏 36°，同时开火，装填系数为 0.75，后坐力为 3.2。子弹速度系数为 1，伤害和穿透系数均为 0.6，寿命 1.5 秒。服务器每秒运行 25 刻，子弹在第 38 刻开始消失。
- Battleship（ID 48）的四门蜂群炮穿透系数从 1 提高到 1.45，自主和可控蜂群同时生效。Harasser 保持 0.45。
- Blaster（ID 70）的圆形主弹缩小 15%，沿用队伍配色。三块外壳和三条分割线围绕深红色圆心，装饰不参与碰撞。主弹从炮口弹出，逐渐减速，最远停在发射时车身中心到水平视野边缘距离的 37.5% 处。弹速加点缩短抵达时间，射程和寿命不变。单击右键可同时引爆自己飞行中和静止的全部主弹，按住右键不会自动引爆后续发射的主弹。每次爆炸放出 24 枚陷阱，内圈和中圈各 6 枚，外圈 12 枚交错排列。最远扩散距离再缩短 10%，`bullet.splitParams.rangeFactor` 从 0.675 降至 0.6075。同一次爆炸的陷阱互不推挤，单枚陷阱的尺寸、伤害、耐久和寿命不变。
- 所有陷阱尺寸增大 30%，包括 Blaster 的分裂陷阱。隐身、破隐和减速规则见 [README](README.md#landmine-and-stalker-cloaks)。
- 本地试玩使用 `node client/test/serve-teams.mjs 18196`。带模型的开发服使用 `node bot/build.mjs --live` 生成 `bot/out/live-server.js`。两个入口共用 `bot/game/pack-server.mjs`，仅在沙盒允许选择扩展车型。

## Triassassin（2026-12-13 上海历史版本）

- 本地设计的沙盒车型，ID 74，排在 Smasher 的沙盒升级列表最后（`[38, 50, 51, 56, 64, 74]`）；普通树、1v1、Spec 和 FFA 都不能选。本体是没有炮管和附件的圆，血量 72，移速系数 1，视野 0.9。加点上限：移速、体伤、血量、回血 10，装填 7，子弹三项 0。定义在 [`bot/game/SandboxTankDefinitions.json`](bot/game/SandboxTankDefinitions.json)，机制在 [`bot/game/tank-mechanics.cjs`](bot/game/tank-mechanics.cjs)。
- 本体或它的三角撞死三角形时，若已有三角少于 1 + 装填点数，就像 Necromancer 收方块那样把它收为己方三角；满了则正常击杀。三角在圆周上等距排开并旋转，数量变化时按当前角度重新排位，转动相位连续。
- 半径：默认 2.2 × 本体尺寸 + 38.9（45 级约 209），按住左键 4.8 × 尺寸 + 38.9（约 411），按住右键 尺寸 + 48.9（约 126）；两键同按以右键为准。半径每 tick 向目标靠近 30%。转速 0.06 × 当前移速 rad/tick：45 级 0 点约 0.079，10 点约 0.155。
- 三角属性取体伤、血量每点对本体效果的一半：血量 30 + 10 × 血量点，接触伤害 5 + 0.5 × 体伤点，伤害倍率与坦克本体相同（对坦克 ×6）。三角不和自己的实体碰撞，击杀归本体所有者；所有者死亡或换车时三角消失。
- `/api/tanks` 变为 73 个车型（19 个沙盒限定）。车型 ID 的异或编码随总数变化，重启前已打开的页面需刷新；两种客户端都读 `/api/tanks`，静态文件不变。
- 检查：`node tools/live-tank-modes-check.mjs` 和 `node tools/triassassin-check.mjs`（参数均为 `SERVER_JS DEFAULT_DPOL SPEC_DPOL`），后者在回环测试服用开发者权限生成三角形，检查收编、上限、间距、三种半径、转速、血量、接触伤害、敌方颜色和换车清除。
- 发布与回滚见 [`runs/deploy/triassassin-2026-12-13/README.md`](runs/deploy/triassassin-2026-12-13/README.md)（`runs/` 不进 Git）：上海只换 `app/server.js`（`e75a84c3…` → `5764ce45…`），空服时由 `install-triassassin.sh install` 切换并自检；回滚用同目录的 `install-triassassin.sh rollback`。

## 训练和评估：后续也保持原样

- 用户确认两辆改动车不构成 Overlord 的本质威胁，本次**不重新评估胜率、不跑回归、不重训**。后续常规训练不需针对两车这次改动更新对手、配点、课程或权重。
- 新车是沙盒玩法，**现在和以后都不加入训练车池、脚本对手、Fleet/Spec AI 选车或真人录像训练样本**。`bot_me … model …` 不支持新车；原观测仍使用已有的 `Other`，不增加分类槽位。原有 Fleet/Spec 条目不增不减。
- `env/`、`train/` 和基础引擎坦克表保持原样。`bot/game/tank-pack.cjs` 建立独立的线上表；训练端的 `ROSTER`、Fleet 顺序和观测布局继续读未改动的基础表。合回源码时也要保留这个边界，**不要把新车并进共用的 `diepcustom/src/Const/TankDefinitions.json`**。

## 构建与回滚

- 新车型配置在 [`bot/game/SandboxTankDefinitions.json`](bot/game/SandboxTankDefinitions.json)，新弹种、炮塔和观战颜色在 [`bot/game/tank-mechanics.cjs`](bot/game/tank-mechanics.cjs)。[`tools/build-live-tanks.mjs`](tools/build-live-tanks.mjs) 默认从原生产包 `07c294441e1815d6b9cfbe39b9c63d1f2af35e125bc98e896588e1af63277381` 重建上海合并包；工作区的普通构建缺线上 v5 接线，不能覆盖生产。更新毒伤预测时用 `node tools/build-live-tanks.mjs CURRENT_SHANGHAI_SERVER OUTPUT_SERVER --poison-only`，该模式核对已发布基线并保留当前车型规则。如需重装欧服同版，请用该服发布目录存档，不要误装上海合并包。
- 服务端重建：`node tools/build-live-tanks.mjs BASE_SERVER_JS OUTPUT_SERVER_JS`。首发只替换 `app/server.js`，两服空闲后使用同一产物。不更改 systemd、代理、模型文件或既有录像。
- 发布目录 `/opt/diep-game/releases/live-tanks-5a86713aab41/` 内保留新包 `server.js` 和原包 `previous.js`。回滚只需在空服窗口核对哈希，将 `previous.js` 原子换回 `app/server.js` 并重启 `diep-game`，无需回滚模型。
- 2026-12-06 北京时间 13:39:06（EU）/ 13:39:08（上海）上线。同一 SHA-256 `5a86713aab4175a5817c987408f0ce8b6a8fbfaa9ccb3edcf601291d3f45fcf8`，两服健康检查和 `/api/tanks`（72 项，含 18 辆新车）确认通过；默认模型哈希没变。以后若复用锁定旧 `server.js` 哈希的模型发布脚本，应核对并更新它的基线哈希，不要为了通过校验回退服务端。
- 13:47（北京）两服热更升级卡片预览，只替换 `app/client/config.js`，未重启。打包时 `tools/deploy-game.sh` 会把 `bot/client/tank-previews.js` 追加到原 `diepcustom/client/config.js`。两服入口已返回相同的新文件，SHA-256 `e5449c7af93aa3f21b057097d2192f62d71c1257bd321026755ed3c6c4c4f7c8`。前端如需单独回滚，原文件在 `/opt/diep-game/releases/client-previews-e5449c7af93a/previous-config.js`，只需原子换回静态文件。
