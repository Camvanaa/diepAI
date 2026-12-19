// Pack this release onto the production bundle (which has v5 inference wiring
// absent from the workspace bot sources). Refuse to patch any other baseline.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { mechanics, packServer, patchDamageIndicator } from "../bot/game/pack-server.mjs";

const BASE = "07c294441e1815d6b9cfbe39b9c63d1f2af35e125bc98e896588e1af63277381";
const LIVE_PACK = "5a86713aab4175a5817c987408f0ce8b6a8fbfaa9ccb3edcf601291d3f45fcf8";
const POISON_PACK = "75afa50b1e5000fe7283c96128b24e3c6f7427520f17feaa4fe7c4ab85822bb2";
const SANDBOX_PACK = "f81df591ea5b736724815ebd55753f3f836ec8011c7a17321fac756a7edec032";
const V5_PACK = "58c7c5db701587a9f1abb825c8031ef53ae27bcddcb759e6f49eda1019cf503c";
const R4_PACK = "39b7d28b7d9cd0c0c2903c754e89916dfda99ae9d07c2e9d240699d4767fa8d3";
const [input, output, variant] = process.argv.slice(2);
if (!input || !output || (variant !== undefined && !["--poison-only", "--chat", "--chat-only"].includes(variant))) {
    throw new Error("usage: node tools/build-live-tanks.mjs BASE_SERVER_JS OUTPUT_SERVER_JS [--poison-only|--chat|--chat-only]");
}

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const buffer = readFileSync(input);
const baseline = sha(buffer);
const known = variant === "--chat-only" ? [V5_PACK, R4_PACK]
    : variant === "--poison-only" ? [LIVE_PACK, POISON_PACK, SANDBOX_PACK] : [BASE];
if (!known.includes(baseline)) throw new Error(`Expected one of these server baselines: ${known.join(", ")}`);
let source = buffer.toString("utf8");

function replace(needle, replacement, count = 1) {
    if (source.split(needle).length - 1 !== count) throw new Error(`Unexpected integration site: ${needle}`);
    source = source.replaceAll(needle, () => replacement);
}

function writeBundle() {
    writeFileSync(output, source, { flag: "wx" });
    console.log(`${sha(source)}  ${output}`);
}

async function appendRoomChat() {
    // Use the existing engine classes. Leave the bundle, including AI wiring and
    // the live tank catalog, byte-for-byte unchanged before this extension.
    const { outputFiles: [chat] } = await build({
        stdin: { resolveDir: fileURLToPath(new URL("..", import.meta.url)), contents: `
            import { installRoomChat } from "./bot/src/room-chat";
            installRoomChat(Client, TankBody);
        ` },
        bundle: true, write: false, platform: "node", format: "iife", target: "node22",
    });
    source += `\n${chat.text}`;
}

if (variant === "--chat-only") {
    await appendRoomChat();
    writeBundle();
    process.exit(0);
}

if (variant === "--poison-only") {
    // The installed packs already wire in the same mechanics. Leave the rest of the
    // matched baseline alone, including any room and catalog restrictions in force.
    const start = source.indexOf("var liveTankMechanics = (function installTankMechanics(");
    const end = source.indexOf("\n});\n", start);
    if (start < 0 || end < 0) throw new Error("Missing live tank mechanics");
    replace(source.slice(start, end + "\n});".length), mechanics);
    if (baseline === LIVE_PACK) patchDamageIndicator(replace);
    writeBundle();
    process.exit(0);
}

source = packServer(source, { legacy: true });
if (variant === "--chat") await appendRoomChat();
writeBundle();
