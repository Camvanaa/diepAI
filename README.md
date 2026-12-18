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

Hold **right click** (or **Shift** in Native) to cloak. Both tanks can move during the 2-second fade, which counts toward the duration. Releasing the button, reaching the time limit or breaking the cloak starts a **30-second cooldown**. Holding through cooldown starts another cloak when ready. Standing still no longer activates it.

**Landmine** (from Smasher) gains **1.2× movement speed** immediately and can cloak for **20 seconds**. Taking more than 10% of its starting maximum HP in cumulative damage ends the cloak. Healing does not reset the damage counter. Once fully cloaked, enemies within 600 world units see a faint outline that gets clearer up close. Native hides enemy nameplates and health bars on that outline. Legacy clients draw a translucent tank at the same opacity.

**Stalker** (from Assassin) can cloak for **30 seconds** at normal speed. Taking damage still costs HP but never breaks the cloak. Fully cloaked Stalkers stay hidden even up close. The first **three bullets** fired during each cloak, including during the fade, deal **1.5× normal damage**. The third shot reveals the Stalker immediately. The damage bonus stays with each bullet in flight. Misses count, and holding fire during reload uses no extra shots.

When the Stalker releases the button, fires its third shot or reaches the time limit, its **movement speed drops by 25% for 8 seconds**. The slow runs during the first 8 seconds of the 30-second cooldown. Movement upgrades still apply during the slow. In the Native client, only the driver sees the tank body darken slightly until normal speed returns.

Rebuild both the patched server and Native client for these features. For a model-free check, run `node bot/build.mjs` and `node --test bot/out/cloaktest.js client/test/render-entity.test.mjs`.

### Room chat and AI rooms

To try room chat, open two Native tabs in the same room and spawn in both. Press **Enter** or tap **Chat** to write, **Enter** or **Send** to send, and **Esc** or **×** to close. Typing pauses your tank controls, not the match. Each message is limited to 160 UTF-16 units; the last 50 messages are kept in the current connection only. The chat entry is hidden in the lobby, on death, and on servers without chat support.

For AI rooms, build with `node bot/build.mjs` and provide a compatible `.dpol` policy. Then run from the `diepcustom/` directory with `HOST=127.0.0.1 PORT=18196 BOT_POLICY=/absolute/path/to/policy.dpol node ../bot/out/server.js`. Production models, training runs and recorded player matches are not included.

## Source for the Shanghai release

The [release build guide](SHANGHAI-SOURCE.md) reproduces the historical Shanghai v5 bundle and explains how to [add room chat to a packaged Shanghai backend](SHANGHAI-SOURCE.md#build-the-shanghai-server-with-room-chat). Native saves FFA achievements in the browser without affecting the server's event stream or normal gameplay notices.

## License

Project source is licensed under [GNU AGPL v3](LICENSE) (`AGPL-3.0-only`). The pinned upstream modifications retain their license and notices. Bundled third-party assets keep their [own licenses and attributions](deploy/vendor/README.md). The optional original diep.io WASM binary is not included or relicensed.
