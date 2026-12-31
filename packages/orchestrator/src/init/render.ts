/** What an `init` verb did, as it is printed: the files it wrote and what comes next, or why it wrote none. */
export function renderWritten(r: {
  ok: boolean;
  written: string[];
  errors: string[];
  next: string[];
}): string {
  if (!r.ok) return r.errors.map((e) => `error: ${e}`).join("\n");
  return [
    `wrote ${r.written.join(", ")}`,
    "next:",
    ...r.next.map((n, i) => `  ${i + 1}. ${n}`),
  ].join("\n");
}
