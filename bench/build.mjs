import * as esbuild from "esbuild";
import { fileURLToPath } from "url";
import path from "path";

const here = path.dirname(fileURLToPath(import.meta.url));

// Client.ts imports `bannedClients` from the server entry (index.ts), which would start uWebSockets.
const stubIndex = {
    name: "stub-index",
    setup(build) {
        build.onResolve({ filter: /^\.$/ }, (args) => {
            if (args.importer.endsWith("Client.ts")) return { path: path.join(here, "stub-index.ts") };
            return undefined;
        });
    },
};

await esbuild.build({
    entryPoints: [path.join(here, "bench.ts")],
    bundle: true,
    platform: "node",
    target: "es2021",
    format: "cjs",
    outfile: path.join(here, "out/bench.js"),
    plugins: [stubIndex],
    external: ["uWebSockets.js"],
    logLevel: "warning",
});
