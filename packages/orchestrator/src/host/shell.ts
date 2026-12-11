/** Bash single-quote a value (the only quoting that survives every byte a token can hold). */
export function shellQuote(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}
