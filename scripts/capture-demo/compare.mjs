#!/usr/bin/env node
// Compares two captures written with `capture-demo.mjs --out <dir>`:
//
//   node scripts/capture-demo/compare.mjs <dir1> <dir2>
//
// For each screenshot: how many pixels differ, and the box around them.
// For demo.gif: whether the files are byte for byte the same, and, from
// demo.frames.json, which frames differ. Exits 1 if anything differs.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { decodePng } from "./png.mjs";

const [first, second] = process.argv.slice(2);
if (first === undefined || second === undefined) {
  console.error("usage: node scripts/capture-demo/compare.mjs <dir1> <dir2>");
  process.exit(2);
}

let differs = false;

for (const name of ["trace-list.png", "trace-detail.png", "diff.png"]) {
  const a = decodePng(readFileSync(path.join(first, name)));
  const b = decodePng(readFileSync(path.join(second, name)));
  if (a.width !== b.width || a.height !== b.height) {
    console.log(`${name}: sizes differ, ${a.width}×${a.height} and ${b.width}×${b.height}`);
    differs = true;
    continue;
  }
  let count = 0;
  let box = { left: Infinity, top: Infinity, right: -1, bottom: -1 };
  for (let pixel = 0; pixel < a.width * a.height; pixel += 1) {
    const offset = pixel * 4;
    if (
      a.data[offset] !== b.data[offset] ||
      a.data[offset + 1] !== b.data[offset + 1] ||
      a.data[offset + 2] !== b.data[offset + 2] ||
      a.data[offset + 3] !== b.data[offset + 3]
    ) {
      count += 1;
      const x = pixel % a.width;
      const y = Math.floor(pixel / a.width);
      box = {
        left: Math.min(box.left, x),
        top: Math.min(box.top, y),
        right: Math.max(box.right, x),
        bottom: Math.max(box.bottom, y),
      };
    }
  }
  const share = ((count / (a.width * a.height)) * 100).toFixed(3);
  if (count === 0) {
    console.log(`${name}: identical (${a.width}×${a.height})`);
  } else {
    differs = true;
    console.log(
      `${name}: ${count} of ${a.width * a.height} pixels differ (${share}%), ` +
        `within x ${box.left}–${box.right}, y ${box.top}–${box.bottom}`,
    );
  }
}

const gifs = [first, second].map((dir) => path.join(dir, "demo.gif"));
if (!gifs.some((file) => existsSync(file))) {
  console.log("demo.gif: in neither (captured with --no-gif)");
  process.exit(differs ? 1 : 0);
}
const [gifA, gifB] = gifs.map((file) => (existsSync(file) ? readFileSync(file) : Buffer.alloc(0)));
if (gifA.equals(gifB)) {
  console.log(`demo.gif: identical (${gifA.length} bytes)`);
} else {
  differs = true;
  console.log(`demo.gif: the files differ (${gifA.length} and ${gifB.length} bytes)`);
}
const manifests = [first, second].map((dir) => path.join(dir, "demo.frames.json"));
if (manifests.every((file) => existsSync(file))) {
  const [framesA, framesB] = manifests.map((file) => JSON.parse(readFileSync(file, "utf8")));
  if (framesA.length !== framesB.length) {
    console.log(`demo.gif frames: ${framesA.length} and ${framesB.length}`);
  } else {
    const changed = framesA.flatMap((frame, index) =>
      frame.sha256 === framesB[index].sha256 && frame.delay === framesB[index].delay ? [] : [index],
    );
    console.log(
      changed.length === 0
        ? `demo.gif frames: all ${framesA.length} identical`
        : `demo.gif frames: ${changed.length} of ${framesA.length} differ (frames ${changed.join(", ")})`,
    );
  }
}

process.exitCode = differs ? 1 : 0;
