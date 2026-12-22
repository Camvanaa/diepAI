// Scalable game tiles based on the supplied Legacy cards. Geometry uses the
// original 60-unit frame so the symbols and labels stay sharp at any HUD scale.
import { shade } from "./dom";

function path(d: string, fill: string, stroke = shade(fill), width = 2.6): string {
    return `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`;
}

function dot(x: number, y: number, r: number, fill = "#ffffff", stroke = shade(fill), width = 2.6): string {
    return `<circle cx="${x}" cy="${y}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`;
}

function cluster(shape: string, points: readonly number[][]): string {
    return points.map(([x, y]) => `<g transform="translate(${x} ${y})">${shape}</g>`).join("");
}

const pink = "#ff94c9", violet = "#ce76db", ink = "#333333", white = "#ffffff";
const triple = [[25.5, 18.3], [25.5, 33.1], [38.3, 25.7]];
const peas = [[28.3, 32.8], [22.8, 24], [37.2, 27.4], [31.7, 18.5]];
const web = path("M0 -10Q2 -4 10 -3Q5 1 6 9Q0 5 -6 9Q-5 1 -10 -3Q-2 -4 0 -10Z", white);
const egg = '<ellipse cx="30" cy="25" rx="9.5" ry="13.5" fill="#fff0b8" stroke="#cfc295" stroke-width="2.6"/>';
function cactus(purple = false): string {
    return path("M0 -13Q3 -9 9 -9Q9 -4 13 0Q9 4 9 9Q3 9 0 13Q-4 9 -9 9Q-9 4 -13 0Q-9 -4 -9 -9Q-4 -9 0 -13Z",
        purple ? "#b438c7" : "#38c75f") + dot(0, 0, 6.9, purple ? "#c274d6" : "#74d68f", "none");
}

const shapes = {
    Basic: dot(30, 26, 8.5),
    Fast: dot(30, 26, 6.1),
    Heavy: dot(30, 26, 10.5, "#bbbbbb"),
    Iris: dot(30, 26, 5.3, violet),
    Leaf: path("M21 38C13 25 28 16 37 14C41 26 39 37 26 37L22 40Z", "#39b54a")
        + path("M23 37Q25 28 34 20", "none", "#2e933c", 2.2),
    Rose: dot(30, 25.5, 8.6, pink),
    Stinger: path("M26.5 20.5L36.5 26L26.5 31.5Z", "#292929"),
    Twin: dot(21.5, 25.5, 6.1) + dot(38.5, 25.5, 6.1),
    Bubble: dot(30, 25.5, 10.2, "#968bed", "#cfcaf7") + dot(33.7, 22, 2.4, "#bbb3f3", "none"),
    Cactus: cluster(cactus(), [[30, 25.5]]),
    Dandelion: path("M22 14L30 26", "none", ink, 5.9) + dot(30, 26, 7.6),
    Faster: dot(30, 25.5, 6, "#feffc9"),
    Honey: path("M20 25.5L25 17H35L40 25.5L35 34H25Z", "#f7cf2f"),
    Missile: path("M20 20L29.5 14.5L36.5 34Z", ink, ink, 3),
    Peas: cluster(dot(0, 0, 6.1, "#8ac255"), peas),
    Rock: path("M20 19L33 14L41 25L33 36L20 32Z", "#777777"),
    Salt: path("M20 21L28 15L37 17L40 26L36 34L27 36L20 30Z", white),
    Web: cluster(web, [[30.5, 25.8]]),
    Wing: path("M19.5 32.5Q35 34 41 18.5Q46 32 35 37Q25 41 19.5 32.5Z", white),
    Corn: path("M22 28Q23 20 28 17.5Q37 20 38 28L29 33.5Q28 27 22 28Z", "#ffe419"),
    Egg: egg,
    Heaviest: dot(30, 25.5, 13.6, ink) + dot(35.8, 19.6, 4.3, "#cccccc", "none"),
    Pollen: cluster(dot(0, 0, 6.2, "#ffe763"), triple),
    Rice: path("M24.5 21.5Q31 23.5 35.5 30.5", "none", "#cfcfcf", 9)
        + path("M24.5 21.5Q31 23.5 35.5 30.5", "none", white, 4),
    Triplet: cluster(dot(0, 0, 6.1), triple),
    "Yin Yang": dot(30, 26, 10.5, ink)
        + path("M30 15.5A5.25 5.25 0 0 1 30 26A5.25 5.25 0 0 0 30 36.5A10.5 10.5 0 0 1 30 15.5Z", white),
    Square: path("M17 22L33 13L43 29L27 38Z", "#ffe869"),
};

type PetalName = keyof typeof shapes;
const variants: Record<string, Partial<Record<PetalName, string>>> = {
    Rare: { Rose: cluster(dot(0, 0, 6.1, pink), triple) },
    Epic: {
        Cactus: cluster(cactus(true), [[30, 25.5]]),
        Peas: cluster(dot(0, 0, 6.1, violet), peas),
        Rose: path("M36 16C41 21 41 31 36 35Q31 37 21 29Q17 25 22 22Q31 15 36 16Z", pink),
    },
};

export function petalIcon(name: PetalName, tier: string): string {
    const symbol = variants[tier]?.[name] ?? shapes[name];
    const size = name.length > 8 ? 9.1 : name.length > 7 ? 10 : 11.2;
    return `<svg viewBox="0 0 60 60" aria-hidden="true" stroke-linejoin="round" stroke-linecap="round">
        <rect width="60" height="60" rx="2.5" fill="var(--rim)"/>
        <path fill="var(--face)" d="M5 5h50v50H5z"/>
        ${symbol}
        <text x="30" y="${tier === "Common" ? 49 : 48}" text-anchor="middle" font-size="${size}" fill="white" stroke="#181719"
              paint-order="stroke fill" stroke-width="1.65">${name}</text>
    </svg>`;
}

export const shopFlower = `<svg viewBox="0 0 72 64" aria-hidden="true" stroke-linejoin="round">
    ${path("M32 51Q5 58 3 30Q25 29 32 51ZM41 50Q45 29 69 31Q68 56 41 50Z", "#85d362", "#214840", 3)}
    <g transform="translate(35 30) rotate(-10)">
        ${Array.from({ length: 6 }, (_, i) => `<ellipse transform="rotate(${60 * i})" cy="-15" rx="10" ry="14" stroke="#214840" stroke-width="3" fill="#fffdeb"/>`).join("")}
        ${dot(0, 0, 12, "#ffc74a", "#845331", 3)}
        ${dot(-3, -4, 3.5, "#fff59e", "none")}
    </g>
</svg>`;
