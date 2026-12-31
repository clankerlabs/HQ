import { useEffect, useRef } from "react";
import { HQ_GRID, TAIL } from "./wordmark.tsx";

// The page's stage: ONE fixed WebGL canvas behind everything, so nothing animated lives in a box.
// Two passes, plain WebGL 1, no library:
//  1. a field of hexagons that drifts at a third of the scroll (parallax): bright and alive behind
//     the hero, a quiet blueprint further down, and lime under the pointer everywhere;
//  2. the hq mark in 3D, one cube per lit square, plus a cloud of loose cubes. On first sight the
//     cubes fly in and lock into the letters where the hero leaves room for them (the element marked
//     data-stage-anchor="hero"). Scroll, and the mark lags behind the page, then breaks apart into
//     the cloud, whose cubes drift past at speeds set by their depth. At the end of the page (the
//     anchor "outro") they lock into the letters again.
// The loop stops while the tab is hidden. For reduced motion it draws one still frame, the mark
// assembled, and the canvas scrolls away with the top of the page (hq.css). Without WebGL the
// anchors show the flat mark instead (data-stage on <html>).

const F = 3.0197; // 1 / tan(0.32): the camera's field of view

const FIELD_VERTEX = `
attribute vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }
`;

const FIELD_FRAGMENT = `
precision mediump float;
uniform vec2 res;
uniform float t;
uniform vec2 mouse;
uniform float scroll;   // device pixels
uniform float hero;     // 1 while the hero is on screen, 0 once it is gone
uniform vec2 origin;    // where the rings start: the mark, in units of the height
uniform float px;       // device pixels per CSS pixel

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < 4; i++) { v += a * noise(p); p *= 2.03; a *= 0.5; }
  return v;
}
vec4 hexCell(vec2 p) {
  vec2 r = vec2(1.0, 1.7320508);
  vec2 h = r * 0.5;
  vec2 a = mod(p, r) - h;
  vec2 b = mod(p - h, r) - h;
  vec2 g = dot(a, a) < dot(b, b) ? a : b;
  return vec4(g, p - g);
}
float hexDist(vec2 p) {
  p = abs(p);
  return max(dot(p, vec2(0.5, 0.8660254)), p.x);
}

void main() {
  float size = 30.0 * px;
  // The field moves up at a third of the page's speed: the page slides over it.
  vec2 frag = gl_FragCoord.xy - vec2(0.0, scroll * 0.33);
  vec4 h = hexCell(frag / size);
  vec2 uv = h.zw * size / res.y;
  vec2 screen = gl_FragCoord.xy / res.y;

  float flow = fbm(uv * 2.0 + vec2(t * 0.05, -t * 0.03));
  float flow2 = fbm(uv * 2.8 - vec2(t * 0.035, t * 0.02) + flow);
  float lit = smoothstep(0.5, 0.78, flow2);

  float wave = exp(-pow((length(screen - origin) - fract(t * 0.11) * 1.9) * 7.0, 2.0)) * hero;
  vec2 m = mouse / res.y;
  float warm = exp(-22.0 * dot(screen - m, screen - m));
  float spark = step(0.992, hash(h.zw + floor(t * 1.5))) * lit * hero;

  float energy = clamp(lit * mix(0.25, 0.75, hero) + wave * 0.6, 0.0, 1.0);
  float edge = smoothstep(0.43, 0.49, hexDist(h.xy));

  vec3 ground = vec3(0.969, 0.945, 0.953);
  vec3 line = vec3(0.91, 0.83, 0.86);
  vec3 pink = vec3(0.761, 0.094, 0.357);
  vec3 lime = vec3(0.651, 0.886, 0.18);

  vec3 fill = mix(ground, mix(pink, lime, max(warm, spark)), (energy * 0.16 + warm * 0.35 + spark * 0.5));
  vec3 stroke = mix(line, mix(pink, lime, warm), clamp(energy + warm, 0.0, 1.0));
  vec3 colour = mix(fill, stroke, edge * (0.45 + 0.55 * clamp(energy + warm, 0.0, 1.0)));

  // Behind the hero the field is quiet on the left, where the words are; below it, quiet everywhere.
  float left = smoothstep(0.1, 0.7, gl_FragCoord.x / res.x);
  float strength = mix(0.5, max(left, warm), hero);
  gl_FragColor = vec4(mix(ground, colour, strength), 1.0);
}
`;

const CUBE_VERTEX = `
attribute vec3 corner;   // the cube's own vertex, in [-0.5, 0.5]
attribute vec3 normal;
attribute vec3 cell;     // where the cube sits in the letters
attribute vec3 field;    // where it floats in the cloud: screen x, screen y in [-1, 1], depth
attribute vec4 meta;     // x: fly-in delay, y: kind (0 mark, 1 the lime block, 2 loose), z: random, w: size in the cloud
uniform float t;
uniform float aspect;
uniform float brk;       // 0: the letters; 1: the cloud
uniform float scrollN;   // the scroll, in screen heights
uniform vec2 lean;
uniform vec3 anchor;     // where the letters stand: screen x, screen y, camera distance
varying vec3 vNormal;
varying vec3 vLocal;
varying float vKind;
varying float vTone;
varying float vScan;
varying float vFog;

vec3 turn(vec3 p, float ry, float rx) {
  float cy = cos(ry), sy = sin(ry);
  p = vec3(cy * p.x + sy * p.z, p.y, -sy * p.x + cy * p.z);
  float cx = cos(rx), sx = sin(rx);
  return vec3(p.x, cx * p.y - sx * p.z, sx * p.y + cx * p.z);
}
vec4 project(vec3 p) {
  return vec4(p.x * ${F.toFixed(4)} / aspect, p.y * ${F.toFixed(4)}, p.z * -1.0105 - 2.0105, -p.z); // near 1, far 200
}

void main() {
  float loose = step(1.5, meta.y);
  float k = clamp((t - meta.x) / 1.4, 0.0, 1.0);
  float ease = 1.0 - pow(1.0 - k, 4.0);
  // Each cube leaves the letters at its own moment, so the mark crumbles rather than pops.
  float b = clamp(max(brk, 1.0 - ease) * 1.3 - meta.z * 0.3, 0.0, 1.0);
  b = mix(b * b * (3.0 - 2.0 * b), 1.0, loose);

  float tumble = b * (t * (0.25 + 0.5 * meta.z) + meta.z * 6.2832);
  vec3 local = turn(corner * 0.94, tumble, tumble * 0.7);
  vec3 nLocal = turn(normal, tumble, tumble * 0.7);

  // In the letters: the whole mark turns slowly and leans towards the pointer; a scan runs through it.
  float scan = exp(-pow((cell.x + 4.0 - mod(t * 2.2, 14.0)) * 0.9, 2.0)) * step(2.2, t) * (1.0 - b);
  float ry = sin(t * 0.35) * 0.42 + lean.x * 0.5 - 0.18;
  float rx = -0.32 + lean.y * 0.25;
  vec3 pm = turn(cell + local + vec3(0.0, 0.0, scan * 0.35), ry, rx);
  pm.z -= anchor.z;
  vec4 inLetters = project(pm);
  inLetters.xy += anchor.xy * inLetters.w;

  // In the cloud: nearer cubes pass faster (parallax), and wrap round off screen.
  float near = clamp((field.z + 12.0) / 12.0, 0.0, 1.0);
  float depth = 16.0 - field.z;
  float sy = mod(field.y + scrollN * (0.35 + 1.1 * near) + t * 0.012 * (0.5 + meta.z) + 1.25, 2.5) - 1.25;
  vec3 pf = vec3(field.x * depth / ${F.toFixed(4)} * aspect, sy * depth / ${F.toFixed(4)}, field.z - 16.0);
  pf += local * meta.w;
  vec4 inCloud = project(pf);

  gl_Position = mix(inLetters, inCloud, b);
  vNormal = mix(turn(nLocal, ry, rx), nLocal, b);
  vLocal = corner;
  vKind = meta.y;
  vTone = meta.z;
  vScan = scan;
  // On a narrow screen the words take the whole width, so the cloud is paler still.
  vFog = b * ((aspect < 1.0 ? 0.55 : 0.32) + 0.4 * (1.0 - near));
}
`;

const CUBE_FRAGMENT = `
precision mediump float;
varying vec3 vNormal;
varying vec3 vLocal;
varying float vKind;
varying float vTone;
varying float vScan;
varying float vFog;

void main() {
  vec3 n = normalize(vNormal);
  vec3 light = normalize(vec3(-0.4, 0.8, 0.6));
  float diffuse = max(dot(n, light), 0.0);
  float rim = pow(1.0 - abs(n.z), 2.0);
  vec3 magenta = vec3(0.878, 0.157, 0.478);
  vec3 deep = vec3(0.478, 0.059, 0.231);
  vec3 lime = vec3(0.651, 0.886, 0.18);
  vec3 ground = vec3(0.969, 0.945, 0.953);
  vec3 base = magenta;
  if (vKind > 0.5 && vKind < 1.5) base = lime;
  if (vKind > 1.5) base = vTone > 0.86 ? lime : (vTone > 0.55 ? deep : magenta);
  vec3 colour = base * (0.42 + 0.62 * diffuse) + max(n.y, 0.0) * 0.12 + rim * 0.18 * lime + vScan * 0.6 * lime;
  // The seams: dark lines where two faces of a cube meet, like armour plates.
  vec3 a = abs(vLocal);
  float second = a.x + a.y + a.z - max(a.x, max(a.y, a.z)) - min(a.x, min(a.y, a.z));
  colour = mix(colour, vec3(0.08, 0.03, 0.06), smoothstep(0.43, 0.48, second) * 0.85);
  // Far cubes fade into the ground, so the words in front of them stay easy to read.
  gl_FragColor = vec4(mix(colour, ground, vFog), 1.0);
}
`;

const FACES: [number[], number[][]][] = [
  [
    [0, 0, 1],
    [
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, 1],
      [-1, 1, 1],
    ],
  ],
  [
    [0, 0, -1],
    [
      [1, -1, -1],
      [-1, -1, -1],
      [-1, 1, -1],
      [1, 1, -1],
    ],
  ],
  [
    [1, 0, 0],
    [
      [1, -1, 1],
      [1, -1, -1],
      [1, 1, -1],
      [1, 1, 1],
    ],
  ],
  [
    [-1, 0, 0],
    [
      [-1, -1, -1],
      [-1, -1, 1],
      [-1, 1, 1],
      [-1, 1, -1],
    ],
  ],
  [
    [0, 1, 0],
    [
      [-1, 1, 1],
      [1, 1, 1],
      [1, 1, -1],
      [-1, 1, -1],
    ],
  ],
  [
    [0, -1, 0],
    [
      [-1, -1, -1],
      [1, -1, -1],
      [1, -1, 1],
      [-1, -1, 1],
    ],
  ],
];
const STRIDE = 16; // corner 3, normal 3, cell 3, field 3, meta 4
const LOOSE = 28;

/** A repeatable random number in [0, 1), so the cloud is the same on every visit. */
function random(seed: number): number {
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

/**
 * A place in the cloud. Most cubes float on the right, a few in a narrow strip on the left edge: the
 * words start on the left, so the middle and the left of the screen stay mostly clear.
 */
function fieldPlace(i: number): number[] {
  const right = random(i + 1) < 0.68;
  const x = right ? 0.32 + random(i + 2) * 0.74 : -0.93 - random(i + 2) * 0.15;
  const y = random(i + 3) * 2.5 - 1.25;
  const z = -12 + random(i + 5) * 12;
  return [x, y, z];
}

function buildMesh(): Float32Array {
  const rows = HQ_GRID.length;
  const cols = HQ_GRID[0]!.length;
  // One cube per lit square of the mark, then the loose ones: each is [cell, field, meta].
  const cubes: number[][] = [];
  HQ_GRID.forEach((line, row) =>
    [...line].forEach((square, col) => {
      if (square !== "█") return;
      const index = cubes.length;
      const tail = row === TAIL.row && col === TAIL.col;
      cubes.push([
        col - (cols - 1) / 2,
        (rows - 1) / 2 - row,
        0,
        ...fieldPlace(index),
        0.2 + index * 0.05 + (tail ? 0.5 : 0),
        tail ? 1 : 0,
        random(index + 11),
        0.9,
      ]);
    }),
  );
  for (let seed = 100; seed < 100 + LOOSE; seed += 1) {
    cubes.push([
      0,
      0,
      0,
      ...fieldPlace(seed),
      0,
      2,
      random(seed + 11),
      0.3 + random(seed + 13) * 0.45,
    ]);
  }
  const data: number[] = [];
  for (const cube of cubes) {
    for (const [normal, quad] of FACES) {
      for (const i of [0, 1, 2, 0, 2, 3])
        data.push(...quad[i]!.map((v) => v * 0.5), ...normal, ...cube);
    }
  }
  return new Float32Array(data);
}

function program(
  gl: WebGLRenderingContext,
  vertex: string,
  fragment: string,
): WebGLProgram | null {
  const make = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return gl.getShaderParameter(shader, gl.COMPILE_STATUS) ? shader : null;
  };
  const vs = make(gl.VERTEX_SHADER, vertex);
  const fs = make(gl.FRAGMENT_SHADER, fragment);
  const p = gl.createProgram();
  if (!vs || !fs || !p) return null;
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  return gl.getProgramParameter(p, gl.LINK_STATUS) ? p : null;
}

type Anchor = { x: number; y: number; distance: number };

/** Where the letters stand for an anchor element: its centre, and the camera distance that fits them in it. */
function anchorFor(rect: DOMRect, vw: number, vh: number, lag: number): Anchor {
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2 + lag;
  const distance = Math.min(
    80,
    Math.max(
      7,
      (3.8 * F * vh) / Math.max(rect.width, 1),
      (2.7 * F * vh) / Math.max(rect.height, 1),
    ),
  );
  return { x: (cx / vw) * 2 - 1, y: 1 - (cy / vh) * 2, distance };
}

export default function Stage() {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const gl = canvas?.getContext("webgl", { antialias: true, alpha: false });
    if (!canvas || !gl) return;
    const fieldProgram = program(gl, FIELD_VERTEX, FIELD_FRAGMENT);
    const cubeProgram = program(gl, CUBE_VERTEX, CUBE_FRAGMENT);
    if (!fieldProgram || !cubeProgram) return;

    const quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );
    const mesh = buildMesh();
    const cubes = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, cubes);
    gl.bufferData(gl.ARRAY_BUFFER, mesh, gl.STATIC_DRAW);
    const vertices = mesh.length / STRIDE;

    const fieldAt = gl.getAttribLocation(fieldProgram, "p");
    const cubeAttributes = (
      ["corner", "normal", "cell", "field", "meta"] as const
    ).map((name) => gl.getAttribLocation(cubeProgram, name));
    const u = (p: WebGLProgram, name: string) => gl.getUniformLocation(p, name);
    const fu = {
      res: u(fieldProgram, "res"),
      t: u(fieldProgram, "t"),
      mouse: u(fieldProgram, "mouse"),
      scroll: u(fieldProgram, "scroll"),
      hero: u(fieldProgram, "hero"),
      origin: u(fieldProgram, "origin"),
      px: u(fieldProgram, "px"),
    };
    const cu = {
      t: u(cubeProgram, "t"),
      aspect: u(cubeProgram, "aspect"),
      brk: u(cubeProgram, "brk"),
      scrollN: u(cubeProgram, "scrollN"),
      lean: u(cubeProgram, "lean"),
      anchor: u(cubeProgram, "anchor"),
    };

    const reduced = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const heroAnchor = document.querySelector<HTMLElement>(
      '[data-stage-anchor="hero"]',
    );
    const outroAnchor = document.querySelector<HTMLElement>(
      '[data-stage-anchor="outro"]',
    );
    const hero = heroAnchor?.closest<HTMLElement>("section");
    const pointer = { x: -1e4, y: -1e4, lx: 0, ly: 0, tx: 0, ty: 0 };
    let dpr = 1;
    let clock = reduced ? 30 : 0;
    let last = performance.now();
    let brk = 0;
    let frame = 0;

    const resize = () => {
      const { width, height } = canvas.getBoundingClientRect();
      // A large screen is drawn at a lower density: the field is soft anyway.
      dpr = Math.min(
        window.devicePixelRatio || 1,
        width * height > 1.6e6 ? 1 : 1.5,
      );
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      gl.viewport(0, 0, canvas.width, canvas.height);
    };

    const draw = () => {
      const vw = canvas.clientWidth;
      const vh = canvas.clientHeight;
      const scrollY = reduced ? 0 : window.scrollY;
      const heroRect = hero?.getBoundingClientRect();
      const gone = heroRect
        ? Math.min(1, Math.max(0, -heroRect.top / Math.max(heroRect.height, 1)))
        : 1;
      let target = heroRect
        ? Math.min(
            1,
            Math.max(0, -heroRect.top / Math.max(heroRect.height * 0.75, 1)),
          )
        : 1;
      let anchor: Anchor = { x: 0.4, y: 0, distance: 18 };
      if (heroAnchor)
        anchor = anchorFor(
          heroAnchor.getBoundingClientRect(),
          vw,
          vh,
          reduced ? 0 : Math.max(0, -(heroRect?.top ?? 0)) * 0.45,
        );
      const outroRect = reduced ? null : outroAnchor?.getBoundingClientRect();
      if (outroRect && outroRect.top < vh) {
        const settle = Math.min(
          1,
          Math.max(0, (vh * 0.95 - outroRect.top) / (vh * 0.55)),
        );
        if (settle > 0) {
          anchor = anchorFor(outroRect, vw, vh, 0);
          target = 1 - settle;
        }
      }
      brk = reduced ? 0 : brk + (target - brk) * 0.1;
      pointer.lx += (pointer.tx - pointer.lx) * 0.06;
      pointer.ly += (pointer.ty - pointer.ly) * 0.06;

      gl.disable(gl.DEPTH_TEST);
      gl.useProgram(fieldProgram);
      gl.bindBuffer(gl.ARRAY_BUFFER, quad);
      for (const at of cubeAttributes)
        if (at >= 0) gl.disableVertexAttribArray(at);
      gl.enableVertexAttribArray(fieldAt);
      gl.vertexAttribPointer(fieldAt, 2, gl.FLOAT, false, 0, 0);
      gl.uniform2f(fu.res, canvas.width, canvas.height);
      gl.uniform1f(fu.t, clock);
      gl.uniform2f(fu.mouse, pointer.x * dpr, (vh - pointer.y) * dpr);
      gl.uniform1f(fu.scroll, scrollY * dpr);
      gl.uniform1f(fu.hero, 1 - gone);
      gl.uniform1f(fu.px, dpr);
      gl.uniform2f(
        fu.origin,
        ((anchor.x + 1) / 2) * (vw / vh),
        (anchor.y + 1) / 2,
      );
      gl.drawArrays(gl.TRIANGLES, 0, 6);

      gl.enable(gl.DEPTH_TEST);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.useProgram(cubeProgram);
      gl.bindBuffer(gl.ARRAY_BUFFER, cubes);
      gl.disableVertexAttribArray(fieldAt);
      let offset = 0;
      [3, 3, 3, 3, 4].forEach((size, i) => {
        const at = cubeAttributes[i]!;
        if (at >= 0) {
          gl.enableVertexAttribArray(at);
          gl.vertexAttribPointer(at, size, gl.FLOAT, false, STRIDE * 4, offset);
        }
        offset += size * 4;
      });
      gl.uniform1f(cu.t, clock);
      gl.uniform1f(cu.aspect, vw / vh);
      gl.uniform1f(cu.brk, brk);
      gl.uniform1f(cu.scrollN, scrollY / vh);
      gl.uniform2f(cu.lean, pointer.lx, pointer.ly);
      gl.uniform3f(cu.anchor, anchor.x, anchor.y, anchor.distance);
      gl.drawArrays(gl.TRIANGLES, 0, vertices);
    };

    const loop = (now: number) => {
      clock += Math.min(0.05, (now - last) / 1000);
      last = now;
      draw();
      frame = document.hidden ? 0 : requestAnimationFrame(loop);
    };
    const wake = () => {
      if (reduced || frame || document.hidden) return;
      last = performance.now();
      frame = requestAnimationFrame(loop);
    };
    const onMove = (event: PointerEvent) => {
      pointer.x = event.clientX;
      pointer.y = event.clientY;
      pointer.tx = (event.clientX / window.innerWidth) * 2 - 1;
      pointer.ty = (event.clientY / window.innerHeight) * 2 - 1;
    };
    // The canvas is fixed, so it is always on screen; what it watches is the page under it.
    const resizer = new ResizeObserver(() => {
      resize();
      draw();
    });

    resize();
    draw();
    canvas.dataset.ready = "true";
    document.documentElement.dataset.stage = "ready";
    resizer.observe(canvas);
    if (heroAnchor) resizer.observe(heroAnchor);
    window.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("visibilitychange", wake);
    wake();

    return () => {
      cancelAnimationFrame(frame);
      resizer.disconnect();
      window.removeEventListener("pointermove", onMove);
      document.removeEventListener("visibilitychange", wake);
      delete document.documentElement.dataset.stage;
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
  }, []);

  return <canvas ref={canvasRef} className="hq-stage" aria-hidden="true" />;
}
