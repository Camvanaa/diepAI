# Rebuild the Shanghai release

For the historical Shanghai v5 backend, reproduce the pinned engine and live tank changes below rather than replacing it with the development server. For the newer R4grus1 backend, use the overlay below to retain the deployed AI and tank settings.

1. In a **separate checkout**, switch to `447c81b` for the historical v5 hashes below. That revision pins the matching server sources, tank pack and overlay. For the current gameplay changes, follow the [local build guide](README.md#run-locally). At the historical revision, complete the upstream engine checkout, patch and `npm ci` steps in [Run locally](README.md#run-locally). Use Node.js 22. The lockfile pins esbuild 0.25.12.
2. The historical v5 server predates the active cloaks for Landmine and Stalker. Remove the cloak hooks from the patched engine in this separate checkout, then apply the [Shanghai source overlay](patches/shanghai-v5.diff) from the repository root. The overlay restores the original visibility checks and live v5 belief inference wiring. Do not apply it in a training checkout.
3. Build and verify the server:

   ```sh
   git -C diepcustom apply -R --include='src/Entity/*' --include='src/Native/*' ../patches/diepcustom-local.diff
   git apply patches/shanghai-v5.diff
   node bot/build.mjs
   printf '%s  %s\n' 07c294441e1815d6b9cfbe39b9c63d1f2af35e125bc98e896588e1af63277381 bot/out/server.js | sha256sum -c
   node tools/build-live-tanks.mjs bot/out/server.js bot/out/shanghai.js
   printf '%s  %s\n' 58c7c5db701587a9f1abb825c8031ef53ae27bcddcb759e6f49eda1019cf503c bot/out/shanghai.js | sha256sum -c
   ```

4. Run `node client/build.mjs` to create the frontend. `client/out/index.html`, `app.js` and `app.js.map` serve `/`; `client/out/mix/` serves `/mix/`, with `legacy.html` also serving `/static/`. The upstream loader comes from the patched checkout. The browser helper scripts in `bot/client/` are appended to upstream `input.js` and `config.js` by the app packaging script.

The release requires operator-supplied model data and runtime configuration. The code and scripts to build the server, client, and training tools are included; no credentials, private deployments, production weights or player records are needed to rebuild the listed artifacts.

## Build the Shanghai server with room chat

After verifying the v5 baseline in step 3, build a **separate** server bundle for Native room chat:

```sh
node tools/build-live-tanks.mjs bot/out/server.js bot/out/shanghai-chat.js --chat
node client/build.mjs --native-only
```

Use `shanghai-chat.js` in place of `shanghai.js` and the new `client/out/index.html`, `app.js` and `app.js.map` for `/`. Both pieces are needed; a static-only update against `shanghai.js` keeps chat hidden. No proxy changes are required. The extension sends only on the existing game WebSocket, only to other in-game Native clients in the same room, and does not write server-side chat history. `/mix/` and `/static/` do not opt in. For a model-free check, follow [Run locally](README.md#run-locally).

To add chat to an **already packaged** Shanghai server instead, including the R4grus1 release (`39b7d28b7d9c…`), run the following against a copy of the installed bundle:

```sh
node tools/build-live-tanks.mjs CURRENT_SERVER_JS NEW_SERVER_JS --chat-only
node client/build.mjs --native-only
```

The builder checks the original bundle's SHA-256 and only appends chat. Use an empty-server window for the backend restart and retain copies of the previous backend and Native homepage together for rollback.
