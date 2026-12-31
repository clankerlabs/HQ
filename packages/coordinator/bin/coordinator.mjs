#!/usr/bin/env node
// Starts the coordinator (src/main.ts). Plain JavaScript, so that a Node too old to run TypeScript can still say so.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(
    `error: the coordinator needs Node 22.18 or newer, and this is ${process.version}`,
  );
  process.exit(1);
}
const { main } = await import("../src/main.ts");
await main(process.argv.slice(2));
