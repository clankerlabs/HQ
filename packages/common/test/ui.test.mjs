// The web kit is TSX, which neither Node nor the root jest transform loads: this bundles it with
// esbuild (JSX automatic, packages external) and renders on the server. `ui.test.ts` runs it.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const here = path.dirname(new URL(import.meta.url).pathname);
// Written under node_modules so the bundle's external packages resolve from this package.
const dir = path.join(here, "../node_modules/.cache/ui-test");
mkdirSync(dir, { recursive: true });
const out = path.join(dir, "ui.mjs");
await build({
  entryPoints: [path.join(here, "../src/ui/index.ts")],
  outfile: out,
  bundle: true,
  format: "esm",
  platform: "node",
  jsx: "automatic",
  packages: "external",
  logLevel: "warning",
});
const ui = await import(pathToFileURL(out).href);
const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");

test("cn merges the way the components do: the later Tailwind class wins", () => {
  assert.equal(ui.cn("px-2 py-1", undefined, "px-4"), "py-1 px-4");
});

test("the primitives render with their slots and variants", () => {
  const html = renderToStaticMarkup(
    h(
      "div",
      null,
      h(ui.Button, { variant: "destructive", size: "sm" }, "Delete"),
      h(ui.Badge, { variant: "success" }, "ok"),
      h(ui.Input, { placeholder: "name" }),
    ),
  );
  for (const want of [
    'data-slot="button"',
    "text-destructive",
    'data-slot="badge"',
    "text-success",
    'data-slot="input"',
  ]) {
    assert.ok(html.includes(want), want);
  }
});

test("a state panel is one shape for loading, error and empty", () => {
  assert.ok(
    renderToStaticMarkup(
      h(ui.StatePanel, { testID: "s", busy: true, title: "Loading" }),
    ).includes("animate-spin"),
  );
  const err = renderToStaticMarkup(
    h(ui.StatePanel, {
      tone: "error",
      title: "Broke",
      body: "b",
      detail: "d",
      actions: [{ label: "Retry" }],
    }),
  );
  assert.ok(err.includes("text-destructive") && err.includes("Retry"));
});
