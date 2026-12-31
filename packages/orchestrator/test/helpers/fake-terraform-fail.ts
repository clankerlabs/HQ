/** Ends a stand-in for `terraform` the way the real one fails. */
export const fail = (m: string): never => {
  process.stderr.write(`Error: ${m}\n`);
  process.exit(1);
};
