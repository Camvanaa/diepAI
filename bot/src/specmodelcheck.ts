// Validate exactly what the game will load before publishing the separate Shanghai spec slot.
import { PolicyStore } from "./bot";
const [file, source] = process.argv.slice(2);
const p = new PolicyStore(file, true).policy;
const m = /^snap_(\d+\.\d{3})M\.pt$/.exec(source);
if (p.header.source !== source || !m || Math.abs(Number(m[1]) * 1e6 - p.header.samples) > 501) throw Error("wrong source or counter");
console.log(JSON.stringify({ source, samples: p.header.samples, classes: p.spec.fleet!.catalog!.length }));
