import * as esbuild from "esbuild";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const outDir = path.join(here, "out");
const vendorDir = path.join(root, "deploy", "vendor");

fs.mkdirSync(outDir, { recursive: true });

const browserBuild = {
    bundle: true,
    platform: "browser",
    target: ["es2020"],
    format: "iife",
    minify: true,
    logLevel: "info",
};
await esbuild.build({
    ...browserBuild,
    entryPoints: [path.join(here, "src", "main.ts")],
    outfile: path.join(outDir, "app.js"),
    sourcemap: true,
});

// Copy HTML + self-hosted font & icon assets (no wail.min.js, no static.diep.io, no WASM)
const controlsStyle = fs.readFileSync(path.join(here, "public", "controls.css"), "utf8");
const withControlsStyle = (html) => html.replace("/* shared controls.css */", controlsStyle);
const sourceStyle = fs.readFileSync(path.join(here, "public", "source-link.css"), "utf8");
const sourceLink = '<a id="source-link" class="source-link" href="https://github.com/Camvanaa/diepAI" target="_blank" rel="noopener" title="diepAI source code (AGPL-3.0)">Source</a>';
const withSourceLink = (html) => html.replace("<!-- source link -->", sourceLink).replace("</head>", `<style>${sourceStyle}</style></head>`);
const nativeHtml = withControlsStyle(fs.readFileSync(path.join(here, "public", "index.html"), "utf8"));
// The standalone interface style goes into the root page only; the comparison layer keeps the reference HTML.
const arenaStyle = ["arena.css", "sandbox-panel.css", "match-board.css"].map(name =>
    fs.readFileSync(path.join(here, "public", name), "utf8")).join("\n");
// Native is served from just / and /app.js. Keep the original high-resolution cards local.
const shopStyle = await esbuild.build({
    entryPoints: [path.join(here, "public", "petal-shop.css")],
    bundle: true, write: false, minify: true,
    loader: { ".png": "dataurl", ".webp": "dataurl" },
});
const rootHtml = withSourceLink(nativeHtml).replace("</head>", `<style>${arenaStyle}\n${shopStyle.outputFiles[0].text}</style></head>`);
if (!rootHtml.includes("#arena-hud")) throw new Error("Root page is missing the interface style");
fs.writeFileSync(path.join(outDir, "index.html"), rootHtml);
for (const asset of ["fonts.css", "ubuntu-700-latin.woff2", "icon.png"]) {
    const src = path.join(vendorDir, asset);
    if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(outDir, asset));
    }
}

// Verify zero external CDN or WASM references in output bundle
const bundleText =
    fs.readFileSync(path.join(outDir, "index.html"), "utf8") +
    "\n" +
    fs.readFileSync(path.join(outDir, "app.js"), "utf8");

const forbidden = [
    /static\.diep\.io/i,
    /cdn\.jsdelivr\.net/i,
    /fonts\.googleapis\.com/i,
    /raw\.githubusercontent\.com/i,
    /WebAssembly\./,
    /\.wasm\b/i,
];
for (const re of forbidden) {
    if (re.test(bundleText)) {
        throw new Error(`Forbidden external/WASM reference matched ${re} in built client!`);
    }
}

const stats = fs.statSync(path.join(outDir, "app.js"));
console.log(`Built pure-native client -> ${outDir}/app.js (${(stats.size / 1024).toFixed(1)} KB, 0 WASM, 0 external CDNs)`);

if (process.argv.includes("--native-only")) process.exit(0);

// The comparison uses the same Native bundle and the existing WASM loader.
const mixDir = path.join(outDir, "mix");
fs.mkdirSync(mixDir, { recursive: true });
fs.copyFileSync(path.join(here, "mix", "mix.css"), path.join(mixDir, "mix.css"));
fs.writeFileSync(path.join(mixDir, "index.html"), withSourceLink(withControlsStyle(fs.readFileSync(path.join(here, "mix", "index.html"), "utf8"))));
await esbuild.build({
    ...browserBuild,
    entryPoints: ["mix.js", "wasm-socket.js"].map((name) => path.join(here, "mix", name)),
    outdir: mixDir,
});
// Only the comparison host applies the device safe-area insets.
fs.writeFileSync(path.join(mixDir, "native.html"), nativeHtml.replace('id="game-stage"', 'id="game-stage" style="inset:0"'));
for (const asset of ["app.js", "app.js.map"]) {
    fs.copyFileSync(path.join(outDir, asset), path.join(mixDir, asset));
}
const wasmHtml = fs.readFileSync(path.join(root, "diepcustom/client/index.html"), "utf8")
    .replace(/<title>[^<]*<\/title>/, "<title>diepAI · WASM reference</title>")
    .replace("<head>", `<head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <style>
          html, body { margin: 0; overflow: hidden; overscroll-behavior: none; -webkit-text-size-adjust: 100%; }
          @media (pointer: coarse) { #textInput { font-size: max(16px, 2.34375vw, 4.16667vh) !important; } }
        </style>`)
    .replace(/https:\/\/cdn\.jsdelivr\.net\/gh\/Qwokka\/[^"\s]+\/wail\.min\.js/g, "/wail.min.js")
    .replace("https://fonts.googleapis.com/css?family=Ubuntu:700", "/fonts.css")
    .replace("https://raw.githubusercontent.com/ABCxFF/diepcustom/main/icon.png", "/icon.png")
    .replace('<input id="textInput">', '<input id="textInput" aria-label="Nickname" enterkeyhint="go" autocapitalize="none" autocomplete="off" spellcheck="false">')
    .replace(/src="\.\/(input|dma|loader)\.js"/g, 'src="/$1.js"')
    .replace('src="./config.js"', 'src="/mix/config.js"');
if (!wasmHtml.includes('src="/loader.js"') || !wasmHtml.includes('src="/mix/config.js"') || /(?:src|href)\s*=\s*"https?:/.test(wasmHtml)) {
    throw new Error("Review WASM page asset rewrites");
}
if (!Buffer.from(wasmHtml).subarray(0, 1024).includes('<meta charset="utf-8" />')) {
    throw new Error("WASM page must declare UTF-8 in its first 1024 bytes");
}
fs.writeFileSync(path.join(mixDir, "legacy.html"), withSourceLink(wasmHtml.replace("</body>", "<!-- source link --></body>")));
fs.writeFileSync(path.join(mixDir, "wasm.html"), wasmHtml.replace('<script src="/loader.js">',
    '<script src="./wasm-socket.js"></script>\n        <script src="/loader.js">'));

// The original WASM config assumes its document URL ends at the site root.
const config = fs.readFileSync(path.join(root, "diepcustom/client/config.js"), "utf8");
const mixConfig = config.replace('const API_URL = `${window.location.href}api/`;', 'const API_URL = `${window.location.origin}/api/`;');
if (mixConfig === config) throw new Error("Review WASM API_URL for the mix view");
const tankPreviews = path.join(root, "bot/client/tank-previews.js");
fs.writeFileSync(path.join(mixDir, "config.js"), mixConfig + (fs.existsSync(tankPreviews) ? fs.readFileSync(tankPreviews, "utf8") : ""));
