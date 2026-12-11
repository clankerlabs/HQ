/**
 * Colour math for legibility: WCAG luminance and contrast, the readable foreground for an
 * arbitrary background, and the smallest nudge that brings a colour to a contrast floor.
 * A brand's accents are layered over a light OR a dark base, so one fixed foreground
 * breaks on the other base; these pick by luminance instead.
 */
interface Rgb {
  r: number;
  g: number;
  b: number;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** `#rgb`, `#rrggbb` or `#rrggbbaa` (the alpha is ignored); null for anything else. */
export function parseHex(hex: string): Rgb | null {
  const m = hex.trim().replace(/^#/, "");
  if (m.length === 3) {
    const r = parseInt(m[0]! + m[0]!, 16);
    const g = parseInt(m[1]! + m[1]!, 16);
    const b = parseInt(m[2]! + m[2]!, 16);
    return [r, g, b].some((v) => Number.isNaN(v)) ? null : { r, g, b };
  }
  if (m.length === 6 || m.length === 8) {
    const r = parseInt(m.slice(0, 2), 16);
    const g = parseInt(m.slice(2, 4), 16);
    const b = parseInt(m.slice(4, 6), 16);
    return [r, g, b].some((v) => Number.isNaN(v)) ? null : { r, g, b };
  }
  return null;
}

export function toHex({ r, g, b }: Rgb): string {
  const h = (v: number) =>
    clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0");
  return `#${h(r)}${h(g)}${h(b)}`;
}

function channelLuminance(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** WCAG relative luminance: 0 black, 1 white. An unreadable colour is 0. */
export function relativeLuminance(hex: string): number {
  const rgb = parseHex(hex);
  if (!rgb) return 0;
  return (
    0.2126 * channelLuminance(rgb.r) +
    0.7152 * channelLuminance(rgb.g) +
    0.0722 * channelLuminance(rgb.b)
  );
}

/** WCAG contrast ratio, 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Black or white, whichever contrasts more with the background. */
export function readableForeground(
  backgroundHex: string,
  dark = "#000000",
  light = "#FFFFFF",
): string {
  return contrastRatio(backgroundHex, dark) >=
    contrastRatio(backgroundHex, light)
    ? dark
    : light;
}

function scaleToward(
  hex: string,
  target: "lighter" | "darker",
  amount: number,
): string {
  const rgb = parseHex(hex);
  if (!rgb) return hex;
  if (target === "lighter")
    return toHex({
      r: rgb.r + (255 - rgb.r) * amount,
      g: rgb.g + (255 - rgb.g) * amount,
      b: rgb.b + (255 - rgb.b) * amount,
    });
  return toHex({
    r: rgb.r * (1 - amount),
    g: rgb.g * (1 - amount),
    b: rgb.b * (1 - amount),
  });
}

/**
 * `color` at a contrast of at least `minRatio` against `background`, nudged lighter on a
 * dark background or darker on a light one only as much as needed; unchanged when it
 * already passes.
 */
export function ensureContrast(
  color: string,
  background: string,
  minRatio = 3,
): string {
  if (!parseHex(color) || !parseHex(background)) return color;
  if (contrastRatio(color, background) >= minRatio) return color;
  const direction = relativeLuminance(background) < 0.5 ? "lighter" : "darker";
  let candidate = color;
  for (let step = 1; step <= 10; step++) {
    candidate = scaleToward(color, direction, step / 10);
    if (contrastRatio(candidate, background) >= minRatio) return candidate;
  }
  return candidate;
}
