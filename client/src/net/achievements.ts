import type { AchievementDef } from "../protocol/constants";

const PREFIX = "diepai-achievement:v1:";

/** The server sends one hash per matching event, not per completed achievement. */
export class AchievementProgress {
    private readonly counts = new Map<string, number>();

    public constructor(private readonly storage?: Pick<Storage, "getItem" | "setItem">) {}

    public advance(defs: ReadonlyMap<string, AchievementDef>, hashes: readonly string[]): AchievementDef[] {
        const unlocked: AchievementDef[] = [];
        for (const hash of hashes) {
            const def = defs.get(hash);
            if (!def) continue;
            const target = def.conds?.find(cond => cond.type === "counter")?.threshold;
            const threshold = typeof target === "number" && Number.isSafeInteger(target) && target > 0 ? target : 1;
            let count = this.counts.get(hash) ?? 0;
            if (count >= threshold) continue;
            const key = PREFIX + hash;
            try {
                const saved = Number(this.storage?.getItem(key));
                if (Number.isSafeInteger(saved)) count = Math.max(count, saved);
            } catch { /* Storage may be blocked; keep progress in memory. */ }
            if (count < threshold) {
                if (++count === threshold) unlocked.push(def);
                try { this.storage?.setItem(key, String(count)); } catch {}
            }
            this.counts.set(hash, count);
        }
        return unlocked;
    }
}
