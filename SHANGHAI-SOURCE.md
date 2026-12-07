# Rebuild the Shanghai release

The current Shanghai release changes the frontend only. For its corresponding server, reproduce the historical v5 baseline and the live tank changes below rather than replacing it with the development server.

1. In a **separate checkout**, complete the upstream engine checkout, patch and `npm ci` steps in [Run locally](README.md#run-locally). Use Node.js 22. The lockfile pins esbuild 0.25.12.
2. Apply the [Shanghai source overlay](patches/shanghai-v5.diff) from the root of that checkout. This restores the live v5 belief inference wiring and excludes training-only scripted changes from this historical build. Do not apply it in a training checkout.
3. Build and verify the server:

   ```sh
   git apply patches/shanghai-v5.diff
   node bot/build.mjs
   printf '%s  %s\n' 07c294441e1815d6b9cfbe39b9c63d1f2af35e125bc98e896588e1af63277381 bot/out/server.js | sha256sum -c
   node tools/build-live-tanks.mjs bot/out/server.js bot/out/shanghai.js
   printf '%s  %s\n' 58c7c5db701587a9f1abb825c8031ef53ae27bcddcb759e6f49eda1019cf503c bot/out/shanghai.js | sha256sum -c
   ```

4. Run `node client/build.mjs` to create the frontend. `client/out/index.html`, `app.js` and `app.js.map` serve `/`; `client/out/mix/` serves `/mix/`, with `legacy.html` also serving `/static/`. The upstream loader comes from the patched checkout. The browser helper scripts in `bot/client/` are appended to upstream `input.js` and `config.js` by the app packaging script.

The release requires operator-supplied model data and runtime configuration. The code and scripts to build the server, client, and training tools are included; no credentials, private deployments, production weights or player records are needed to rebuild the listed artifacts.
