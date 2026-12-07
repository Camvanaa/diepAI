import * as esbuild from "esbuild";
import { fileURLToPath } from "url";
import path from "path";

const here = path.dirname(fileURLToPath(import.meta.url));
// node env/build.mjs [OUT_DIR]: another output directory (default env/out) stages a build without
// replacing the bundles that running trainers and evaluations use.
const outDir = path.resolve(process.argv[2] ?? path.join(here, "out"));

// Client.ts imports `bannedClients` from the server entry (index.ts), which would start uWebSockets.
const stubIndex = {
    name: "stub-index",
    setup(build) {
        build.onResolve({ filter: /^\.$/ }, (args) => {
            if (args.importer.endsWith("Client.ts")) return { path: path.join(here, "../bench/stub-index.ts") };
            return undefined;
        });
    },
};

for (const name of ["worker", "selftest", "fleettest", "ambushtest"]) {
    await esbuild.build({
        entryPoints: [path.join(here, `src/${name}.ts`)],
        bundle: true,
        platform: "node",
        target: "es2021",
        format: "cjs",
        outfile: path.join(outDir, `${name}.js`),
        plugins: [stubIndex],
        external: ["uWebSockets.js"],
        logLevel: "warning",
    });
}
