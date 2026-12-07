import { fitVisibleViewport } from "../src/ui/viewport";

const layers = document.getElementById("layers");
const wasm = document.getElementById("wasm-layer");
const native = document.getElementById("native-layer");
const buttons = document.querySelectorAll("#controls button");
let onSocket;
let sampleInput;
let readScene;
let menuKeyAt;
fitVisibleViewport(layers);

window.__DIEP_MIX__ = {
    start(source, receive, scene, menuTarget) {
        if (source !== native.contentWindow) return;
        onSocket = receive;
        readScene = scene;
        menuKeyAt = menuTarget;
        sampleInput = undefined;
        wasm.src = `./wasm.html${location.search}${location.hash}`;
    },
    onWasmSocket(source, socket) {
        if (source === wasm.contentWindow) onSocket?.(socket);
    },
    onWasmInput(source, sample) {
        if (source === wasm.contentWindow) sampleInput = sample;
    },
    readInput(source) {
        return source === native.contentWindow ? sampleInput?.() : undefined;
    },
    readScene(source) {
        return source === wasm.contentWindow ? readScene?.() : undefined;
    },
    menuKeyAt(source, x, y) {
        return source === wasm.contentWindow ? menuKeyAt?.(x, y) : undefined;
    },
};

for (const button of buttons) {
    button.addEventListener("click", () => {
        layers.dataset.view = button.dataset.view;
        for (const item of buttons) item.setAttribute("aria-pressed", String(item === button));
        wasm.contentWindow.focus();
    });
}

// Load the passive decoder first so it never misses the first packet of a connection.
native.src = `./native.html${location.search}`;
