# diepAI

diepAI is a self-hosted tank game based on [DiepCustom](https://github.com/ABCxFF/diepcustom), with a native Canvas client and server-side AI opponents. It is not affiliated with diep.io.

- [Play on the Shanghai server](http://1.15.71.78:8090/) — standalone Native, no WebAssembly required.
- [Compare Native and WASM](http://1.15.71.78:8090/mix/) — choose either view or a 50/50 overlay of one game session.
- [Original WASM reference](http://1.15.71.78:8090/static/) — optional. Its rendering and binary are unchanged.

## Run locally

With Git and Node.js 22 on Linux, run this from the repository root. No AI weights are needed for the local game below.

```sh
git clone https://github.com/ABCxFF/diepcustom.git diepcustom
git -C diepcustom switch --detach fabf3af46b18d203a2eed724e699b5bf9b3447e1
git -C diepcustom apply ../patches/diepcustom-local.diff
npm ci
node client/build.mjs
node client/test/serve-teams.mjs 18196
```

In a second terminal, run `node client/dev-proxy.mjs 18186 18196`, then open <http://127.0.0.1:18186/>. Both servers bind to loopback. The optional WASM view also needs access to the original WASM host.

### Landmine and Stalker cloaks

Click the **right mouse button** once to cloak and again to cancel. Native also accepts a tap of **Shift**. Landmine fades out over 2 seconds and Stalker within 1.5 seconds. Both tanks can move during the fade, which counts toward the duration. Each reveal starts a **30-second cooldown**. Click again after the cooldown to activate a new cloak.

**Landmine** (from Smasher) gains **1.2× movement speed** immediately and can cloak for **20 seconds**. Taking more than 20% of its starting maximum HP in cumulative damage ends the cloak. Healing does not reset the damage counter. The driver sees the entire tank fade to 25% opacity. Enemies within 600 world units see the body and both guards fade together to an opacity of 35% at zero distance, 17.5% at 300 and zero at 600. Native hides the nameplate and health bar from enemies once the fade ends.

From the start of the fade, Native shows a miniature Landmine above each threatened enemy within 720 units. Everyone who can see that player can see the warning. The closer the nearest cloaked Landmine, the clearer the icon.

**Stalker** (from Assassin) can cloak for up to **20 seconds** at **70% of normal speed**, starting on the first tick of the fade. Taking damage still costs HP but never breaks the cloak. Fully cloaked Stalkers stay hidden even up close. The first **three bullets** fired during each cloak, including during the fade, deal **1.5× normal damage**. The third shot reveals the Stalker immediately. The damage bonus stays with each bullet in flight. Misses count, and holding fire during reload uses no extra shots.

When the Stalker cancels its cloak, fires its third shot or reaches the time limit, it moves at **75% of normal speed for 8 seconds**. The slow runs during the first 8 seconds of the 30-second cooldown. Movement upgrades still apply during the slow. In Native, the driver and other players see the body darken by 15% until normal speed returns.

### Sandbox weapons and tank balance

The local server above includes the extended Sandbox tree. Spawn in Sandbox, open the console with **Home**, then use `game_set_level 45` and `game_set_tank Star` to try a tank by name.

To edit a Sandbox tank, search for its name in [SandboxTankDefinitions.json](bot/game/SandboxTankDefinitions.json). Each entry lists the hull, individual barrels, projectiles and stat limits in the engine's format. [tank-pack.cjs](bot/game/tank-pack.cjs) holds the changes to existing tanks and the Sandbox upgrade paths.

| Tank | Controls and changes |
| --- | --- |
| All tanks | Base maximum HP increases by 50. Level and stat bonuses stay the same. |
| Triplet, Penta Shot and Triple Twin | All three deal 0.65× bullet damage. Bullet health is 0.8× for Triplet and 0.9× for the other two. |
| Quad Tank, Octo Tank and Fortress | All eight Octo Tank guns deal 0.7× damage. Quad Tank and Fortress each have four bullet barrels dealing 0.85× damage. The four Fortress trap launchers keep 0.7× damage. |
| Spread Shot | The reload interval multiplier drops from 2 to 1.75. |
| Slit Shot | Upgrade from Triple Shot at level 45 in Sandbox. The center gun alternates with the two outer guns. Their large rounds have 0.9× penetration and 0.55× damage. The four smaller guns fire Gunner rounds in pairs with a 1.75× reload interval. |
| Streamliner and Fortress | Streamliner has 1.25× bullet speed and 0.25 recoil. Fortress has 10% shorter bullet barrels and unchanged trap barrels. |
| Gunner, Auto Gunner and Fast Gunner | The four main guns of Gunner and Auto Gunner fire bullets that take 0.6× knockback. Auto Gunner's turret is unchanged. Fast Gunner has 1.8× bullet speed, 50% faster reload and 0.5× bullet knockback received. |
| Tri-Angle branch | All seven tanks have zero front recoil. Fighter's side guns reload with the front gun. Booster's two outer rear guns have 0.5 recoil. |
| Harasser | Upgrade from Tri-Angle at level 45 in Sandbox. Left click or **E** fires the front gun, two rear thrusters and two side launchers. Each launcher fires at half the rate of a Battleship barrel. Both swarms hunt independently of your aim. They have 0.45× penetration and 0.15× damage and last 2.64 seconds, three quarters of a Battleship swarm's lifetime. |
| Predator | Right click once to lock the scope at a point in the world. Click again for a smooth return to the tank in Native. **F** switches between a three-shot burst (default, 1.6× bullet speed, 15% faster reload) and three simultaneous shots from the same muzzle (1.4× bullet speed, normal reload). Switching applies to the next volley and preserves the current volley’s timing and reload progress. |
| Sniper, Assassin, Stalker, Ranger and Hunter | All five have 1.6× bullet speed. Sniper, Assassin and Stalker bullets take 0.3× knockback. Ranger has a 0.6 field factor and its bullets take 0.15× knockback. |
| Viper and Glacier | Upgrade from Sniper to Assassin, then choose Viper or Glacier at level 45. Viper's damage stat is named **Poison Concentration**. |
| Manager | Press **F** to fade out within 1.5 seconds. The tank moves at **70% of normal speed** from activation until 20 seconds elapse or it launches its sixth new drone, whichever comes first. The timer keeps running at the six-drone cap. Revealing starts a 30-second cooldown. Drones start invisible and fade in over 2 seconds. They move at 1.2× speed during their first second and throughout the owner's cloak, including the fade. The bonuses do not stack. |
| Necromancer | Both barrels share a cap of 22 square drones. Each Drone Count point adds three slots, up to 43 at 7 points. Drone speed is 0.77×. |
| Overtrapper | One launcher supplies four player-controlled drones. The other supplies four autonomous drones. |
| Annihilator | Bullet penetration and damage both increase by 30%. The new multipliers are 2.6× for penetration and 3.9× for damage. |
| Hybrid | Main gun bullet speed increases by 10% to 0.77×. Drone targeting radius increases by 50% from 990 to 1,485. |
| Overtrapper and Hybrid | Drones match Overlord’s speed at the same upgrade level (0.8×). |
| Falcon | Right click fires the sniper. Left click or **E** fires only the three rear guns. |
| Tyrant | **F** launches rocket drones in Native. Regular drones replenish automatically. Left click and **E** cannot launch rockets. |
| Plaguebringer | Right click anchors the current square carriers. Neither drone type repels. Hold left click or toggle **E** to steer mobile drones and launch poison drones from anchored carriers. Stop firing to pause launches and let drones hunt. Each carrier fires four drones from each of its four barrels, then self-destructs when all 16 are gone. Poison drones have an outgoing push factor of 1 and deal twice the previous poison damage. Contact damage, poison duration and incoming knockback stay the same. Carrier production runs at half speed. Carrier barrels are 10% smaller and fire at a quarter of their previous rate. Poison drones keep their size, have 0.8× speed, never time out and can outlive their carrier. |
| Cell | Left click launches a cell at 30% of its own maximum health. Hold left click or toggle **E** to steer all cells. Stop firing for automatic targeting. Each right click splits eligible cells once. They also split on death, with up to two divisions per branch and four cells in play. Both types of division produce full-health offspring. The pair spreads smoothly to either side of the aim direction with no forward impulse. While firing, the pair's center follows the cursor from the first movement tick at the offspring's normal speed. Moving the cursor during the 0.24-second division immediately redirects the pair. Each cell retains its own health bar even at full health. |
| Flame Thrower | Both barrels reach 1.2× the original range, down from 1.5×. Direct damage falls linearly from 100% at the muzzle to 62.5% at half range and 25% at maximum range. Flame Duration uses the penetration slot. Each of its seven points adds 1.5 projectile HP and 0.75 seconds of burn time, starting at 2 HP and 0.5 seconds. Reload only affects fire rate. Every half second, burning deals 20% of upgraded base damage at any range (5.6 at seven Flame Damage points). Additional hits refresh the duration without stacking or postponing a pulse. The ember squares vary in size up to 80% of the flame size and use the shooter's team color or orange for unteamed players. |
| Skimmer and Rocketeer | Both main guns have a reload factor of 3.5. Skimmer's missiles and secondary shots are 15% larger. Its missiles have 4× penetration and its secondary shots have 0.6× damage and 0.4× penetration. Rocketeer missiles have 8× penetration. |
| Glider | Upgrade from Destroyer at level 45 in Sandbox. The launcher has 4 reload and 3 recoil. Its missiles last 4 seconds with 4× penetration, 1× damage and 0.5× speed. Two rear guns fire together at 36° to either side of the rear axis with 0.75 reload and 3.2 recoil. Each shot lasts 1.5 seconds with 1× speed, 0.6× damage and 0.6× penetration. |
| Battleship | All four swarm launchers have a penetration multiplier of 1.45. |
| Blaster | Shells slow to a stop at 37.5% of the distance from the firing position to the horizontal edge of the view. Bullet Speed shortens the travel time. Right click to detonate all moving and stationary shells once per press. Each shell retains its lifetime, 15% smaller radius, three panels and dark red center. Each explosion releases 24 traps in two rings of six and a staggered outer ring of twelve. Fragment reach drops another 10% to 60.75% of the original. Individual trap stats stay the same. |
| Star (formerly Triassassin) | The body and guards are 15% smaller at 1× movement speed and 0.8× incoming knockback. Three equal pentagons spin at 0.5×, 1× and 1.5× Smasher’s rotation speed. Each Health Regen point adds one triangle slot, from 1 to 11. Native shows captured triangles shrinking to 55% of their original radius over 0.32 seconds. They take half knockback and push as hard as ordinary triangles. The smaller body keeps the same orbit distances, including the 10% bonus on left click and the tight orbit on right click. |
| Landmine, Auto Smasher and Cell | 1.15× base speed and 0.8× incoming knockback. Landmine's cloak still multiplies its speed by 1.2. Auto Smasher’s two barrels share one rotating mount and target, with staggered fire. |
| Spike | 1.1× base speed and 0.8× incoming knockback. Hold right click to spend the red energy bar for 30% more speed and double body damage. All four guards rotate at 75% of their original speed normally and 150% while boosting. Acceleration replaces Reload and adds 0.25s per point to a 1s burst, up to 3.5s. Energy starts recharging immediately after release or exhaustion at 4% per second (25s from empty), independent of Health Regen. After exhaustion, release and press again to boost. |
| Mega Smasher | 1.1× base speed and 0.1× incoming knockback. Every 15 seconds, add a shield worth 8% of maximum HP plus 3% per Health Regen point, up to 100% of maximum HP. Each gain takes effect immediately and fills the light blue bar above HP over 0.25 seconds in Native. Hits drain the shield first, even during the animation. |
| All traps | The trap radius and collision size increase by 30%, including Blaster fragments. |

In Native, press **N** to break all current turret and drone locks and turn off automatic targeting. Press **N** again to resume. Manual aiming, steering, repulsion and drone production still work. The switch stays set during chat and resets on death or reconnect.

Only Auto 3 and Auto 5 scan a square centered on the tank with sides equal to the horizontal view width. Other automatic turrets keep their circular range of 1,870 units. All turrets lead moving targets using projectile speed, launch impulse, drag and muzzle position. Auto 3 and Auto 5 retain 10% longer barrels and 1.25× bullet speed. Drones keep their 10% larger circular range (900 to 990 for standard drones). Within their firing arcs, both turrets and drones prioritize visible enemy players over shapes. A valid player lock stays stable. Cloaking breaks it immediately, including during the fade and while a nearby Landmine is translucent. Drones lead moving targets and account for their own drift.

Rebuild the patched server and Native client together, then refresh open tabs. Run `node bot/build.mjs --live` and `node --test bot/out/cloaktest.js client/test/tank-pack.test.mjs client/test/render-entity.test.mjs` for model-free checks.

### 4v4 practice

Open **4v4** from the Native lobby or use `/?mode=4v4`. A player gets a seat on the smaller team when they spawn. Each team has four seats and players keep their seats through death until disconnecting. There is no countdown or win condition. The full Sandbox class tree is available through normal leveling. Sandbox cheats and admin commands are disabled.

Three lanes connect the blue base in the southwest and the red base in the northeast. Each base measures 1,725 × 1,725 units. The arena uses the standard grid and team colors, with dark gray jungle walls on the minimap. Neutral jungle squares respawn 70 seconds after defeat. Ordinary jungle triangles and pentagons respawn after 12 seconds. The first player spawn starts the practice clock, which resets when the last player leaves.

| Wave time | Bricks per team at each crossing |
| --- | --- |
| 0:45 through 3:45 | Three squares |
| 4:30 through 9:45 | Two squares and a triangle |
| 10:30 onward | A square, a triangle and a pentagon |

Waves appear every 45 seconds and expire after 25 seconds. Only the opposing team can break them. Lane squares, triangles and pentagons have 1.3× normal size and grant 500, 1,500 and 2,500 XP respectively.

Health increases every three minutes on the practice clock and stays capped from minute 30 onward.

| Target | Starting HP | HP per step | Maximum HP |
| --- | ---: | ---: | ---: |
| All lane bricks | 400 | 410 | 4,500 |
| Large buff pentagons | 800 | 820 | 9,000 |

The four large pentagons grant 3,000 XP and respawn 120 seconds after defeat. **Indigo** gives 10% more movement speed and 20% faster reload. **Orange** hits slow enemy tanks by 10% for three seconds and add 15 damage once per projectile per enemy, or once a second per drone or body in sustained contact. Both buffs last 90 seconds and can coexist. The killer inherits the remaining time on each buff.

### Sandbox controls and scores

In Native, **T** toggles a live scoreboard in any game. It shows class, level, XP and seven equipment slots. 4v4 shows the two rosters separately. The original WASM client is unchanged.

To enable the Native **Admin** button and **F2**, configure `SANDBOX_ADMIN_PASSWORD` on the server before startup. Leave it unset to disable the panel. Use a private password and WSS on shared hosts. Password authentication grants management rights for the current Sandbox connection. Only password holders can grant or revoke another player's management rights. Lock the panel or disconnect to end access.

The panel controls arena size, shape population, FFA or team play, guest cheats, practice bots and bosses. Player controls include kicks and temporary 10-minute address bans with an unban action. An address shared with an administrator is protected. Bots spawned by the panel use the engine AI independently of policy training. The panel manages up to 16 of these bots.

### Petal shop

Press **Tab** while alive in Native to browse the 38 [Legacy petals](https://florrio.wiki.gg/zh/wiki/旧/花瓣) by rarity. Press **Tab** again or **Esc** to close the shop. Tank controls pause while the match continues. The seven equipment slots are empty in this preview. Purchases, stats and passive effects are not implemented.

### Room chat and AI rooms

To try room chat, open two Native tabs in the same room and spawn in both. Press **Enter** or tap **Chat** to write, **Enter** or **Send** to send, and **Esc** or **×** to close. Typing pauses your tank controls, not the match. Each message is limited to 160 UTF-16 units; the last 50 messages are kept in the current connection only. The chat entry is hidden in the lobby, on death, and on servers without chat support.

For AI rooms with the extended Sandbox catalog, build with `node bot/build.mjs --live` and provide a compatible `.dpol` policy. Then run from the `diepcustom/` directory with `HOST=127.0.0.1 PORT=18196 BOT_POLICY=/absolute/path/to/policy.dpol node ../bot/out/live-server.js`. Production models, training runs and recorded player matches are not included.

## Source for the Shanghai release

The [release build guide](SHANGHAI-SOURCE.md) reproduces the historical Shanghai v5 bundle and explains how to [add room chat to a packaged Shanghai backend](SHANGHAI-SOURCE.md#build-the-shanghai-server-with-room-chat). Native saves FFA achievements in the browser without affecting the server's event stream or normal gameplay notices.

## License

Project source is licensed under [GNU AGPL v3](LICENSE) (`AGPL-3.0-only`). The pinned upstream modifications retain their license and notices. Bundled third-party assets keep their [own licenses and attributions](deploy/vendor/README.md). The optional original diep.io WASM binary is not included or relicensed.
