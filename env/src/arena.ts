import type GameServer from "../../diepcustom/src/Game";
import ArenaEntity, { ArenaState } from "../../diepcustom/src/Native/Arena";
import ShapeManager from "../../diepcustom/src/Misc/ShapeManager";

/** Sandbox-style shape manager whose shape count is set per episode (Sandbox uses 12.5 per player). */
export class DuelShapeManager extends ShapeManager {
    public count = 12;

    protected get wantedShapes() {
        return this.count;
    }

    public forget() {
        this.shapes.length = 0;
    }
}

/** Open arena without bosses or countdown; bounds and shape count are set by the episode. */
export class DuelArena extends ArenaEntity {
    static override GAMEMODE_ID = "duel";

    public shapeManager: DuelShapeManager;

    public constructor(game: GameServer) {
        super(game);
        this.shapeManager = new DuelShapeManager(this);
        (this as any).shapes = this.shapeManager;
        this.bossManager = null;
        this.state = ArenaState.OPEN;
        game.enableAchievements = false;
        this.updateBounds(2500, 2500);
    }
}
