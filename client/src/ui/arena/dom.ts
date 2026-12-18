type Attrs = Record<string, string | number | boolean | undefined>;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", attrs: Attrs = {},
    children: (Node | string)[] = []): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    for (const [key, value] of Object.entries(attrs)) {
        if (value === undefined || value === false) continue;
        node.setAttribute(key, value === true ? "" : String(value));
    }
    node.append(...children);
    return node;
}

export function withIcon<T extends HTMLElement>(node: T, svg: string): T {
    node.insertAdjacentHTML("afterbegin", svg);
    return node;
}

export function setText(node: HTMLElement, text: string): void {
    if (node.textContent !== text) node.textContent = text;
}

export function setShown(node: HTMLElement, shown: boolean): void {
    if (node.hidden === shown) node.hidden = !shown;
}

export function toggleClass(node: Element, name: string, on: boolean): void {
    if (node.classList.contains(name) !== on) node.classList.toggle(name, on);
}

export function setStyle(node: HTMLElement, prop: string, value: string): void {
    if (node.style.getPropertyValue(prop) !== value) node.style.setProperty(prop, value);
}

/** Buttons inside the game must not keep focus, or the controller ignores game keys. */
export function noFocus(node: HTMLElement): void {
    node.addEventListener("mousedown", e => e.preventDefault());
}

function channels(hex: string): [number, number, number] {
    const n = parseInt(hex.replace("#", "").slice(0, 6), 16) || 0;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function css([r, g, b]: number[]): string {
    return "#" + ((1 << 24) | (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b)).toString(16).slice(1);
}

/** The border of each face is the same hue at 81% brightness. */
export function shade(hex: string, keep = .81): string {
    return css(channels(hex).map(c => c * keep));
}

export function tint(hex: string, amount = .45): string {
    return css(channels(hex).map(c => c + (255 - c) * amount));
}

export function paint(node: HTMLElement, face: string): void {
    setStyle(node, "--c", face);
    setStyle(node, "--d", shade(face));
    setStyle(node, "--l", tint(face));
}
