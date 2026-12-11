/**
 * Design tokens as DATA: a flat map of names to CSS values per theme, rendered to custom
 * properties. The NAMES are the contract a shared stylesheet or component reads; the
 * VALUES are a brand's and are passed in by each product. Nothing here is a palette.
 */
export type TokenValues = Readonly<Record<string, string>>;

export interface ThemeTokens<T extends TokenValues = TokenValues> {
  dark: T;
  light: T;
}

const TOKEN_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** Checks the names (lowercase, dashed) and that both themes name the same set. */
export function defineThemeTokens<T extends TokenValues>(
  tokens: ThemeTokens<T>,
): ThemeTokens<T> {
  const dark = Object.keys(tokens.dark).sort();
  const light = Object.keys(tokens.light).sort();
  for (const name of [...dark, ...light])
    if (!TOKEN_NAME.test(name))
      throw new Error(
        `token \`${name}\` is not lowercase words joined by dashes`,
      );
  const missing = [
    ...dark.filter((n) => !light.includes(n)).map((n) => `${n} (light)`),
    ...light.filter((n) => !dark.includes(n)).map((n) => `${n} (dark)`),
  ];
  if (missing.length)
    throw new Error(`tokens missing a value: ${missing.join(", ")}`);
  return tokens;
}

/** `--name: value;` lines, one per token, in the map's order. */
export function tokensToCssVars(
  tokens: TokenValues,
  opts: { prefix?: string; indent?: string } = {},
): string {
  const prefix = opts.prefix ?? "--";
  const indent = opts.indent ?? "  ";
  return Object.entries(tokens)
    .map(([name, value]) => `${indent}${prefix}${name}: ${value};`)
    .join("\n");
}

/**
 * The two rule sets a page carries: the dark values on `:root`, the light ones under the
 * theme attribute `applyTheme` sets.
 */
export function themeCss(
  tokens: ThemeTokens,
  opts: { prefix?: string; darkSelector?: string; lightSelector?: string } = {},
): string {
  const dark = opts.darkSelector ?? ":root";
  const light = opts.lightSelector ?? ':root[data-theme="light"]';
  return `${dark} {\n${tokensToCssVars(tokens.dark, opts)}\n}\n\n${light} {\n${tokensToCssVars(tokens.light, opts)}\n}\n`;
}
