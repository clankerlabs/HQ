#!/usr/bin/env node
// Writes public/icon.svg (the favicon) from the mark's own grid in src/Wordmark.tsx, so the two are one
// drawing. `--check` fails when the committed file differs (test/page.test.mjs runs it).
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, "..", "public", "icon.svg");

export function readGrid(source = readFileSync(path.join(here, "..", "src", "Wordmark.tsx"), "utf8")) {
  const grid = [...source.match(/HQ_GRID = \[([\s\S]*?)\];/)[1].matchAll(/"([█░]+)"/g)].map(m => m[1]);
  const [, row, col] = source.match(/TAIL = \{ row: (\d+), col: (\d+) \}/).map(Number);
  return { grid, tail: { row, col } };
}

export function iconSvg({ grid, tail } = readGrid()) {
  const cell = 3.5, depth = cell * 0.42;
  const width = grid[0].length * cell + depth, height = grid.length * cell + depth;
  const ox = (32 - width) / 2, oy = (32 - height) / 2;
  const n = v => Number(v.toFixed(2));
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#1a0d14"/>`];
  for (let row = grid.length - 1; row >= 0; row -= 1) {
    for (let col = 0; col < grid[row].length; col += 1) {
      if (grid[row][col] !== "█") continue;
      const isTail = row === tail.row && col === tail.col;
      const [front, top, side] = isTail ? ["#a6e22e", "#d3f58f", "#5f8a12"] : ["#e0287a", "#ff7fb4", "#7a0f3b"];
      const x = n(ox + col * cell), y = n(oy + row * cell + depth);
      parts.push(`<path d="M${n(x + cell)} ${y}l${n(depth)} ${n(-depth)}v${cell}l${n(-depth)} ${n(depth)}z" fill="${side}"/>`);
      parts.push(`<path d="M${x} ${y}l${n(depth)} ${n(-depth)}h${cell}l${n(-depth)} ${n(depth)}z" fill="${top}"/>`);
      parts.push(`<rect x="${x}" y="${y}" width="${cell}" height="${cell}" fill="${front}"/>`);
    }
  }
  return `${parts.join("")}</svg>\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const svg = iconSvg();
  if (process.argv.includes("--check")) {
    if (readFileSync(OUT, "utf8") !== svg) { console.error("public/icon.svg is not the mark's drawing: run node scripts/icon.mjs"); process.exit(1); }
  } else writeFileSync(OUT, svg);
}
