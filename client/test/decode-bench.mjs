// Protocol decode throughput benchmark (Node/V8) against real diepcustom wire format.
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

await esbuild.build({
    entryPoints: [
        path.join(root, "client/src/protocol/coder.ts"),
        path.join(root, "client/src/protocol/constants.ts"),
        path.join(root, "client/src/protocol/state.ts"),
        path.join(root, "client/src/protocol/decoder.ts"),
    ],
    outdir: "/tmp/diep-native-bench",
    outExtension: { ".js": ".mjs" },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
});

const { PacketWriter } = await import("/tmp/diep-native-bench/coder.mjs");
const { WorldState } = await import("/tmp/diep-native-bench/state.mjs");
const { decodePacket } = await import("/tmp/diep-native-bench/decoder.mjs");

function buildCreatePacket(count, tick) {
    const w = new PacketWriter(count * 64);
    w.u8(0).vu(tick).vu(0).vu(count); // 0 deletes, count creations
    for (let i = 1; i <= count; i++) {
        // entid(hash=1, id=i), isCreate=1
        w.vu(1).vu(i).u8(1);
        // Components: Relations(0), Physics(3), Health(4), Position(10), Style(11)
        let at = -1;
        for (const c of [0, 3, 4, 10, 11]) {
            w.u8((c - at) ^ 1);
            at = c;
        }
        w.u8(1);
        // Fields in FIELD_ORDER for {0, 3, 4, 10, 11}:
        w.vi((i * 73) % 4000 - 2000); // 0 Position.y
        w.vi((i * 131) % 4000 - 2000); // 1 Position.x
        w.vi(Math.round(((i * 0.37) % 6.28) * 64)); // 2 Position.angle
        w.float(25 + (i % 40)); // 3 Physics.size
        w.vu(i % 15); // 6 Style.color
        w.vu((i % 5) + 1); // 10 Physics.sides
        w.vu(0); // 12 Health.flags
        w.float(1.0); // 17 Physics.absorbtionFactor
        w.float(100); // 19 Health.maxHealth
        w.vu(1); // 20 Style.flags (isVisible)
        w.vu(0); // 23 Position.flags
        w.u8(0); // 32 Relations.team (null)
        w.vi(Math.round(7.5 * 64)); // 42 Style.borderWidth
        w.float(42); // 44 Physics.width
        w.u8(0); // 49 Relations.owner (null)
        w.float(85); // 50 Health.health
        w.float(1.0); // 52 Style.opacity
        w.u8(0); // 58 Relations.parent (null)
        w.vu(i); // 59 Style.zIndex
        w.float(8.0); // 62 Physics.pushFactor
        w.vu(0); // 63 Physics.flags
    }
    return w.toUint8Array();
}

function buildUpdatePacket(count, tick) {
    const w = new PacketWriter(count * 24);
    w.u8(0).vu(tick).vu(0).vu(count); // 0 deletes, count updates
    for (let i = 1; i <= count; i++) {
        // entid(hash=1, id=i), isCreate=0, isUpdate=1
        w.vu(1).vu(i).u8(0).u8(1);
        // Update fields 0(y), 1(x), 2(angle), 50(health)
        let at = -1;
        w.u8((0 - at) ^ 1); at = 0; w.vi(((i * 73 + tick * 7) % 4000) - 2000);
        w.u8((1 - at) ^ 1); at = 1; w.vi(((i * 131 + tick * 11) % 4000) - 2000);
        w.u8((2 - at) ^ 1); at = 2; w.vi(Math.round((((i * 0.37 + tick * 0.05) % 6.28)) * 64));
        w.u8((50 - at) ^ 1); at = 50; w.float(50 + ((tick + i) % 50));
        w.u8(1);
    }
    return w.toUint8Array();
}

function pct(sorted, p) {
    return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

console.log("=== Native JS Binary Protocol Decode Benchmark (25Hz server = 40,000 us/tick budget) ===");
for (const count of [100, 300, 600, 1000]) {
    const state = new WorldState();
    const createPkt = buildCreatePacket(count, 1);
    decodePacket(createPkt, state, 0);

    // Pre-generate 20 update packets to avoid measuring packet generation
    const packets = [];
    for (let k = 0; k < 20; k++) packets.push(buildUpdatePacket(count, k + 2));

    // Warmup JIT
    for (let i = 0; i < 400; i++) decodePacket(packets[i % 20], state, i * 40);

    const ITERS = 2000;
    const times = new Float64Array(ITERS);
    const memBefore = process.memoryUsage().heapUsed;
    for (let i = 0; i < ITERS; i++) {
        const t0 = performance.now();
        decodePacket(packets[i % 20], state, i * 40);
        times[i] = (performance.now() - t0) * 1000; // microseconds
    }
    const memAfter = process.memoryUsage().heapUsed;
    times.sort();
    const avg = times.reduce((a, b) => a + b, 0) / ITERS;
    const avgBytes = packets[0].byteLength;
    console.log(
        `entities=${String(count).padStart(4)} | pkt=${String(avgBytes).padStart(5)} B | ` +
        `avg=${avg.toFixed(1).padStart(6)} us | p50=${pct(times, 0.5).toFixed(1).padStart(6)} us | ` +
        `p95=${pct(times, 0.95).toFixed(1).padStart(6)} us | p99=${pct(times, 0.99).toFixed(1).padStart(6)} us | ` +
        `budget=${((avg / 40000) * 100).toFixed(2)}% | heapDelta=${((memAfter - memBefore) / 1024).toFixed(1)} KB`
    );
}
