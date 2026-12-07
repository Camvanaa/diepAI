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

For AI rooms, build with `node bot/build.mjs` and provide a compatible `.dpol` policy. Then run from the `diepcustom/` directory with `HOST=127.0.0.1 PORT=18196 BOT_POLICY=/absolute/path/to/policy.dpol node ../bot/out/server.js`. Production models, training runs and recorded player matches are not included.

## Source for the Shanghai release

The [release build guide](SHANGHAI-SOURCE.md) reproduces the live Shanghai server bundle and the frontend, with the pinned upstream source, local changes and artifact checksums. This release fixes repeated FFA achievement notices: repeated score events do not retrigger an unlock, and counter achievements notify only at their threshold. Native saves progress in the browser, without affecting the server's event stream or normal gameplay notices.

## License

Project source is licensed under [GNU AGPL v3](LICENSE) (`AGPL-3.0-only`). The pinned upstream modifications retain their license and notices. Bundled third-party assets keep their [own licenses and attributions](deploy/vendor/README.md). The optional original diep.io WASM binary is not included or relicensed.
