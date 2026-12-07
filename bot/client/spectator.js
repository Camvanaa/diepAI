
// Spectator zoom (PLAN 11.31, appended to input.js by tools/deploy-game.sh): the mouse wheel and the +/- keys
// send bot_zoom to the server, which changes the field of view of spectators and ignores it for players.
(() => {
    let pending = 0;
    let timer = 0;
    const encoder = new TextEncoder();
    const send = () => {
        timer = 0;
        const steps = Math.max(-10, Math.min(10, pending));
        pending = 0;
        const socket = window.Game && window.Game.socket;
        if (!steps || !socket || socket.readyState !== WebSocket.OPEN) return;
        // Same packet as a console command (loader.js Module.executeCommand): 6, name, 0, argument count, args.
        socket.send(new Uint8Array([6, ...encoder.encode("bot_zoom"), 0, 1, ...encoder.encode(String(steps)), 0]));
    };
    const zoom = (steps) => {
        pending += steps;
        if (!timer) timer = setTimeout(send, 80);
    };
    window.addEventListener("wheel", (e) => {
        if (e.deltaY) zoom(e.deltaY > 0 ? 1 : -1);
    }, { passive: true });
    window.addEventListener("keydown", (e) => {
        if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
        if (document.activeElement && /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) return;
        if (e.key === "-" || e.key === "_") zoom(1);
        else if (e.key === "=" || e.key === "+") zoom(-1);
    });
})();
