import * as fs from "node:fs";
import * as path from "node:path";

/** Changes the text of a file of `dir`. */
export const edit = (dir: string, rel: string, f: (t: string) => string) =>
  fs.writeFileSync(
    path.join(dir, rel),
    f(fs.readFileSync(path.join(dir, rel), "utf8")),
  );
