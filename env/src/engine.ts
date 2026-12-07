// Engine patches shared by training workers, self-tests and (later) the in-server bot.
import HashGrid from "../../diepcustom/src/Physics/HashGrid";

/** Replaces Math.random (the engine's only randomness source) with a seeded mulberry32 stream. */
export function installSeededRandom(seed: number) {
    let s = seed >>> 0;
    Math.random = () => {
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

let patched = false;

function ascending(a: number, b: number) {
    return a - b;
}

/**
 * Same collision pairs, iteration order and query results as upstream HashGrid, but without the
 * per-tick allocations: cell arrays are reused and only the cells used this tick are visited
 * (in ascending key order, like upstream's full scan), the 32 KB query map is only cleared when
 * its ids run low, and the 16.8 MB pair bitset is cleared word-by-word instead of zero-filled.
 */
export function patchHashGrid() {
    if (patched) return;
    patched = true;
    const proto = HashGrid.prototype as any;

    proto.preTick = function (this: any, _tick: number) {
        const widthInCells = (this.game.arena.width + 255) >> 8;
        const heightInCells = (this.game.arena.height + 255) >> 8;
        this.hashMul = widthInCells;
        const map: number[][] = this.hashMap;
        const used: number[] = this._used || (this._used = []);
        for (let i = 0; i < used.length; ++i) map[used[i]].length = 0;
        used.length = 0;
        // Far-away keys (projectiles outside the arena) would otherwise keep the array huge.
        const cells = widthInCells * heightInCells;
        if (map.length > 4 * cells + 64) map.length = cells;
        if (this.lastQueryId > 0xf000) {
            this.queryIdMap.fill(0);
            this.lastQueryId = 0;
        }
        this.gameLeftX = this.game.arena.arenaData.values.leftX;
        this.gameTopY = this.game.arena.arenaData.values.topY;
        this.isLocked = false;
    };

    proto.postTick = function (this: any, _tick: number) {
        this.isLocked = true;
    };

    proto.insert = function (this: any, entity: any) {
        if (this.isLocked) throw new Error("HashGrid is locked! Cannot insert() entity outside of tick");
        const { sides, size, width } = entity.physicsData.values;
        const { x, y } = entity.positionData.values;
        const isLine = sides === 2;
        const halfWidth = isLine ? size / 2 : size;
        const halfHeight = isLine ? width / 2 : size;
        const topX = (x - halfWidth - this.gameLeftX) >> 8;
        const topY = (y - halfHeight - this.gameTopY) >> 8;
        const bottomX = (x + halfWidth - this.gameLeftX) >> 8;
        const bottomY = (y + halfHeight - this.gameTopY) >> 8;
        const map: number[][] = this.hashMap;
        const used: number[] = this._used || (this._used = []);
        for (let cy = topY; cy <= bottomY; ++cy) {
            for (let cx = topX; cx <= bottomX; ++cx) {
                const key = Math.abs(cx + cy * this.hashMul);
                const cell = map[key];
                if (!cell) {
                    map[key] = [entity.id];
                    used.push(key);
                } else {
                    if (cell.length === 0) used.push(key);
                    cell.push(entity.id);
                }
            }
        }
    };

    proto.forEachCollisionPair = function (this: any, callback: (a: any, b: any) => void) {
        if (this.isLocked) throw new Error("HashGrid is locked! Cannot forEachCollisionPair() entity outside of tick");
        const seen: Uint32Array = this.collisionPairsSeen;
        const touched: number[] = this._touched || (this._touched = []);
        for (let i = 0; i < touched.length; ++i) seen[touched[i]] = 0;
        touched.length = 0;
        const inner = this.game.entities.inner;
        const map: number[][] = this.hashMap;
        const used: number[] = this._used || (this._used = []);
        used.sort(ascending);
        for (let u = 0; u < used.length; ++u) {
            const cell = map[used[u]];
            if (cell.length < 2) continue;
            for (let a = 0; a < cell.length - 1; ++a) {
                const eidA = cell[a];
                const entityA = inner[eidA];
                if (!entityA || entityA.hash === 0) continue;
                for (let b = a + 1; b < cell.length; ++b) {
                    const eidB = cell[b];
                    if (eidA === eidB) continue;
                    const entityB = inner[eidB];
                    if (!entityB || entityB.hash === 0) continue;
                    const lo = eidA < eidB ? eidA : eidB;
                    const hi = eidA < eidB ? eidB : eidA;
                    const tri = Math.floor(hi * (hi - 1) / 2) + lo;
                    const idx = tri >>> 5;
                    const mask = 1 << (tri & 31);
                    if ((seen[idx] & mask) !== 0) continue;
                    if (seen[idx] === 0) touched.push(idx);
                    seen[idx] |= mask;
                    if (eidA < eidB) callback(entityA, entityB);
                    else callback(entityB, entityA);
                }
            }
        }
    };
}

/** Keeps stdout free for the binary protocol: engine logging goes to stderr. */
export function routeConsoleToStderr() {
    const write = (...args: unknown[]) => process.stderr.write(args.map(String).join(" ") + "\n");
    console.log = write;
    console.info = write;
    console.warn = write;
}
