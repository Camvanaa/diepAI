/** Keep the game stage inside the soft-keyboard viewport, without overriding user pinch zoom. */
export function fitVisibleViewport(stage: HTMLElement): void {
    const view = window.visualViewport;
    if (!view || window !== window.top) return;
    const update = () => {
        const height = window.innerHeight;
        const atScale = Math.abs(view.scale - 1) < .01;
        const clipped = atScale && (view.height < height - 1 || view.offsetTop > 1);
        stage.style.setProperty("--visible-top", clipped ? `${Math.round(view.offsetTop)}px` : "0px");
        stage.style.setProperty("--visible-bottom", clipped ? `${Math.max(0, Math.round(height - view.height - view.offsetTop))}px` : "0px");
    };
    view.addEventListener("resize", update);
    view.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    update();
}
