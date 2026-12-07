import { DeviceControls } from "../src/input/deviceControls";

// Installed only on /mix/wasm.html, before the unmodified WASM loader runs.
if (window.frameElement?.id === "wasm-layer") {
    const mix = window.parent.__DIEP_MIX__;
    let activeSocket;
    let automaticState = () => 0, backgroundFrame;
    window.WebSocket = class extends WebSocket {
        // The loader passes a view of reusable WASM memory, so retain only the last small input.
        lastInput = new Uint8Array(16);
        inputLength = 0;
        inputPaused = false;
        keepAutomatic = false;
        release;

        constructor(...args) {
            super(...args);
            this.binaryType = "arraybuffer";
            this.addEventListener("message", ({ data }) => {
                if (!data.byteLength || new Uint8Array(data, 0, 1)[0] !== 0) return;
                // The server accepts only the first movement packet in a tick. Resend once
                // after an Update if the immediate release followed another input that tick.
                if (this.release) {
                    if (this.readyState === WebSocket.OPEN) this.send(this.release);
                    this.release = undefined;
                }
                if (this.inputPaused && this.keepAutomatic && automaticState(false)) {
                    // The loader's onmessage must decode this Update first. Only then poll the
                    // reference input if RAF has stopped, retaining its own aim/wire encoder.
                    Promise.resolve().then(() => { if (this === activeSocket) backgroundFrame?.(); });
                }
            });
            activeSocket = this;
            mix?.onWasmSocket(window, this);
        }

        send(data) {
            if (ArrayBuffer.isView(data) && data[0] === 1 && data !== this.release) {
                if (this.inputPaused && (!this.keepAutomatic || !automaticState())) return;
                if (data.byteLength <= this.lastInput.length) {
                    this.lastInput.set(data);
                    this.inputLength = data.byteLength;
                }
            }
            super.send(data);
        }

        pauseInput(keepAutomatic = false) {
            if (this.inputPaused && this.keepAutomatic === keepAutomatic) return;
            this.inputPaused = true;
            this.keepAutomatic = keepAutomatic;
            if (this.readyState !== WebSocket.OPEN || !this.inputLength) return;
            // Release physical buttons without touching the last aim. Blur retains E's switch;
            // controller menu navigation still suspends all firing. Never open another socket.
            let at = 1;
            while (at < this.inputLength && (this.lastInput[at++] & 0x80)) {}
            if (at >= this.inputLength) return;
            this.release = new Uint8Array(2 + this.inputLength - at);
            this.release[0] = 1;
            this.release[1] = keepAutomatic ? automaticState() & 1 : 0;
            this.release.set(this.lastInput.subarray(at, this.inputLength), 2);
            this.send(this.release);
        }

        resumeInput() {
            this.inputPaused = false;
            this.keepAutomatic = false;
            this.release = undefined;
        }
    };

    // The input bridge is deliberately pinned to the reference build. Standalone Native has no ABI dependency.
    if (BUILD === "6f59094d60f98fafc14371671d3ff31ef4d75d9e") {
        const held = new Uint8Array(256);
        const snapshot = {
            flags: 0, mouseScreenX: 0, mouseScreenY: 0,
            autoSpin: false, autoSpinAngle: 0, pingMs: 0,
            autoFire: false, holdUpgradePreview: false, holdMaxStat: false,
            nickname: undefined, upgradesIgnored: false, menuInput: false,
        };
        const canvas = document.getElementById("canvas");
        const devices = new DeviceControls();
        // Bit 0 is E, bit 1 is C; these are local switches, not held-key bits.
        automaticState = (requireTank = true) => {
            if (!Module.HEAPU8 || Module.isAborted || (requireTank && !Module.exports?.hasTank()) || Module.HEAPU32[50448 >>> 2]) return 0;
            return +!!Module.HEAPU8[104465] | (+!!Module.HEAPU8[50304] << 1);
        };
        // Route the standard pad through the same keyboard/mouse ABI as touch. This server
        // consumes digital movement bits; the legacy pad import would instead send bit 9.
        ASM_CONSTS[9362] = "empty";
        const bindings = [[1, 1], [2, 87], [4, 65], [8, 83], [16, 68], [128, 3]];
        let sentKeys = 0, pending, pointerRelease = false, blurred = false;
        let desktopX, desktopY;
        const setKeys = (next) => {
            if (!window.input || next === sentKeys) return;
            for (const [flag, code] of bindings) {
                if ((sentKeys ^ next) & flag) {
                    if (next & flag) window.input.keyDown(code);
                    else window.input.keyUp(code);
                }
            }
            sentKeys = next;
        };
        const mouse = (x, y) => {
            const scale = 1 / window.unscale(1);
            const sx = Math.trunc(x * scale), sy = Math.trunc(y * scale);
            const i32 = Module.HEAP32;
            if (sx !== i32[50232 >>> 2] || sy !== i32[50236 >>> 2]) window.input.mouse(sx, sy);
        };
        const updateAim = () => {
            const angle = devices.aimAngle;
            if (angle === undefined || !window.input) return;
            // The normal mouse-to-world transform is still owned by the reference itself.
            const radius = Math.min(innerWidth, innerHeight) * .44;
            mouse(innerWidth / 2 + Math.cos(angle) * radius, innerHeight / 2 + Math.sin(angle) * radius);
        };
        const select = (x, y) => {
            const target = document.elementFromPoint(x, y);
            if (target === Module.textInput) { target.focus({ preventScroll: true }); return; }
            if (target !== canvas) return;
            const scene = mix?.readScene(window);
            const key = mix?.menuKeyAt(window, x, y);
            if (scene?.playerKey && key === undefined) return;
            pending = key ? { code: key } : { code: 1, x, y };
        };
        const enter = () => {
            window.focus();
            pending = { code: 13 };
        };
        const reset = () => {
            devices.reset();
            pending = undefined;
            pointerRelease = false;
            sentKeys = 0;
            window.input?.blur();
            activeSocket?.pauseInput(true);
        };
        const takeDesktop = () => {
            if (devices.usingDevice) {
                devices.takeDesktop();
                if (desktopX !== undefined && window.input) mouse(desktopX, desktopY);
            }
        };
        const setupInput = window.setupInput;
        window.setupInput = () => {
            setupInput();
            devices.mount(window.frameElement.parentElement, canvas, {
                takeover: () => { window.input.blur(); sentKeys = 0; },
                changed: () => {
                    setKeys(pointerRelease ? devices.flags & ~1 : devices.flags);
                    if (!pointerRelease) updateAim();
                },
                hover: mouse,
                select, enter,
                hitTest: (x, y) => mix?.menuKeyAt(window, x, y) !== undefined,
                facing: () => Math.atan2(window.unscale(Module.HEAP32[50236 >>> 2]) - innerHeight / 2,
                    window.unscale(Module.HEAP32[50232 >>> 2]) - innerWidth / 2),
                touchEntry: true,
            });
            const resize = () => devices.setSize(innerWidth, innerHeight);
            window.addEventListener("resize", resize);
            resize();
            let before = performance.now();
            let lastFrameAt = before;
            backgroundFrame = () => {
                if ((!blurred && !document.hidden) || !activeSocket?.keepAutomatic || !automaticState(false) ||
                    !Module.isRunning || Module.exception !== null) return;
                const now = performance.now();
                if (now - lastFrameAt < 30) return; // do not double-poll while normal RAF still runs
                lastFrameAt = before = now;
                window.input.blur();
                sentKeys = 0;
                // Exactly the callback used by Module.loop, without scheduling another RAF.
                // Poll once after tank loss too, so f982 can clear C/E before the next life.
                // No copied Native position/aim and no altered WASM binary or legacy /static/.
                Module.exports.dynCallV(Module.mainFunc);
                // A final reference frame can clear C/E after death. Its ordinary input was
                // suppressed while paused, so explicitly release the server-side bits too.
                if (!automaticState()) activeSocket?.pauseInput();
            };
            // Sample immediately before the reference frame consumes held buttons. A tap is held
            // across exactly one reference frame so short touches don't lose their click edge.
            Module.scheduler = (render) => requestAnimationFrame(() => {
                const now = performance.now();
                lastFrameAt = now;
                const scene = mix?.readScene(window);
                const player = scene?.playerKey ?? 0;
                const entry = scene?.entry === "Play" && Module.textInputContainer.style.display !== "block" ? "" : scene?.entry ?? "";
                const wasDevice = devices.usingDevice;
                devices.setScene(player, entry, blurred || document.hidden || !!(player && Module.HEAPU32[50448 >>> 2]));
                devices.sample((now - before) / 1000);
                if (blurred || document.hidden) activeSocket?.pauseInput(true);
                else if (player && devices.navigating) activeSocket?.pauseInput();
                else if (activeSocket?.inputPaused) activeSocket.resumeInput();
                if (wasDevice && !devices.usingDevice && desktopX !== undefined) mouse(desktopX, desktopY);
                before = now;

                const tap = pending;
                pending = undefined;
                setKeys(tap?.code === 1 || pointerRelease ? devices.flags & ~1 : devices.flags);
                if (tap && !blurred && !document.hidden) {
                    if (tap.x !== undefined) mouse(tap.x, tap.y);
                    window.input.flushInputHooks();
                    window.input.keyDown(tap.code);
                    render();
                    window.input.keyUp(tap.code);
                    // f451 reads the pointer again on release. Restoring a held stick's aim here
                    // would move off the card before the reference consumes the click.
                    pointerRelease = tap.code === 1;
                } else if (pointerRelease) {
                    render();
                    pointerRelease = false;
                    setKeys(devices.flags);
                    updateAim();
                } else {
                    updateAim();
                    render();
                }
            });
        };

        canvas.addEventListener("pointermove", (e) => {
            if (e.pointerType === "touch") return;
            desktopX = e.clientX; desktopY = e.clientY;
            takeDesktop();
        });
        canvas.addEventListener("pointerdown", (e) => {
            if (e.pointerType !== "touch") takeDesktop();
            else if (blurred) window.focus();
        });
        window.addEventListener("keydown", (e) => {
            if (e.isComposing || e.keyCode === 229) { e.stopImmediatePropagation(); return; }
            takeDesktop();
        }, true);
        window.addEventListener("blur", () => { blurred = true; reset(); });
        window.addEventListener("focus", () => { blurred = false; if (!document.hidden) activeSocket?.resumeInput(); });
        window.addEventListener("pagehide", reset);
        document.addEventListener("visibilitychange", () => {
            if (document.hidden) reset();
            else if (!blurred) activeSocket?.resumeInput();
        });

        mix?.onWasmInput?.(window, () => {
            if (typeof Module === "undefined" || !Module.HEAPU32 || !window.unscale || Module.isAborted) return;
            const { HEAPU8: u8, HEAPU32: u32, HEAP32: i32, HEAPF64: f64 } = Module;
            // Func 474 updates the held-key map at 50244 synchronously (JS keyDown / keyUp).
            // Its first node and count are at +8/+12 (func 989); every node has key/value at +8/+12.
            held.fill(0);
            if (!u32[50448 >>> 2]) { // the input-suppression gate used by func 982 (e.g. console)
                for (let node = u32[50252 >>> 2], left = Math.min(u32[50256 >>> 2], 256);
                    node && left > 0 && node + 12 < u8.length; node = u32[node >>> 2], left--) {
                    const code = u32[(node + 8) >>> 2];
                    if (code < held.length) held[code] = u8[node + 12];
                }
            }
            snapshot.autoFire = !!u8[104465]; // toggled by E in func 982
            snapshot.flags =
                (held[1] || held[32] || snapshot.autoFire ? 1 << 0 : 0) |
                (held[87] || held[38] ? 1 << 1 : 0) |
                (held[65] || held[37] ? 1 << 2 : 0) |
                (held[83] || held[40] ? 1 << 3 : 0) |
                (held[68] || held[39] ? 1 << 4 : 0) |
                (held[3] || held[16] ? 1 << 7 : 0);
            if (blurred || document.hidden) snapshot.flags = u32[50448 >>> 2] ? 0 : +snapshot.autoFire;
            if (devices.navigating) snapshot.flags = 0;
            snapshot.menuInput = devices.navigating || devices.usingDevice;
            snapshot.holdUpgradePreview = !!held[85]; // U
            snapshot.holdMaxStat = !!held[77]; // M
            snapshot.nickname = Module.textInput?.value;
            snapshot.upgradesIgnored = !!u8[104756]; // f451's local Ignore toggle, not a server field

            // Func 985 stores device-space mouse coords; native's camera transform takes CSS pixels.
            snapshot.mouseScreenX = window.unscale(i32[50232 >>> 2]);
            snapshot.mouseScreenY = window.unscale(i32[50236 >>> 2]);
            // Funcs 465/466: auto-spin is angle offset + local clock (1 rad/s), not the network angle.
            snapshot.autoSpin = !!u8[50304];
            snapshot.autoSpinAngle = f64[50312 >>> 3] + performance.now() / 1000;
            return snapshot;
        });
    }
}
