// `./file?text` is that file as it is, for what this server hands on rather than runs (scripts/build.ts, `as-text`).
declare module "*?text" {
  const text: string;
  export default text;
}
