import * as esbuild from "esbuild";
import { fileURLToPath } from "url";
import path from "path";
import { readFileSync, writeFileSync } from "node:fs";
import { packServer } from "./game/pack-server.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

// Headless tools must not start uWebSockets: Client.ts imports `bannedClients` from the server entry.
const stubIndex = {
    name: "stub-index",
    setup(build) {
        build.onResolve({ filter: /^\.$/ }, (args) => {
            if (args.importer.endsWith("Client.ts")) return { path: path.join(here, "../bench/stub-index.ts") };
            return undefined;
        });
    },
};

// The server's uWebSockets imports go through src/uws-shim.ts (binds HOST instead of every interface).
const uwsShim = {
    name: "uws-shim",
    setup(build) {
        build.onResolve({ filter: /^uWebSockets\.js$/ }, (args) => {
            if (args.importer.includes(`${path.sep}diepcustom${path.sep}`)) return { path: path.join(here, "src/uws-shim.ts") };
            return { path: "uWebSockets.js", external: true };
        });
    },
};

const common = { bundle: true, platform: "node", target: "es2021", format: "cjs", external: ["uWebSockets.js"], logLevel: "warning" };

await esbuild.build({ ...common, entryPoints: [path.join(here, "src/server.ts")], outfile: path.join(here, "out/server.js"), plugins: [uwsShim] });
if (process.argv.includes("--live")) {
    const source = readFileSync(path.join(here, "out/server.js"), "utf8");
    writeFileSync(path.join(here, "out/live-server.js"), packServer(source));
}
for (const name of ["paritytest", "arenatest", "behavior", "repeltest", "offscreen", "tactics", "imitatetest", "recordertest", "modeltest", "roomtest", "specmodelcheck", "specroomtest", "beliefdata", "beliefab", "beliefparity", "cloaktest"]) {
    await esbuild.build({ ...common, entryPoints: [path.join(here, `src/${name}.ts`)], outfile: path.join(here, `out/${name}.js`), plugins: [stubIndex] });
}
