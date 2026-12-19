import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claimSharedWorkdir } from "../../src/infra/automation.js";
import { claimVerdict, readClaim } from "../../src/infra/work-claim.js";

describe("the claim on a shared work folder", () => {
  const probe = (pid: number): "running" | "gone" =>
    pid === 4242 ? "running" : "gone";

  it.each([
    // the file names this process: the folder is ours already
    ["9", "9", "mine", "keep"],
    ["  9\n", "9", "mine", "keep"],
    // another process that is running
    ["4242", "9", "running", "refuse"],
    // a process that is no longer running
    ["77", "9", "gone", "replace"],
    // no pid at all: empty, damaged, another sort of text, or a file that could not be read
    ["", "9", "unreadable", "replace"],
    ["not-a-pid", "9", "unreadable", "replace"],
    ["12 13", "9", "unreadable", "replace"],
    [undefined, "9", "unreadable", "replace"],
  ] as const)(
    "%j (this process is %s) reads %s: %s",
    (text, mine, reading, verdict) => {
      expect(readClaim(text, mine, probe)).toBe(reading);
      expect(claimVerdict(reading)).toBe(verdict);
    },
  );

  it("claimSharedWorkdir replaces an empty or damaged claim, keeps its own and refuses a running holder's", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "claim-"));
    const file = path.join(dir, ".in-use");
    fs.writeFileSync(file, "");
    expect(claimSharedWorkdir(dir)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(String(process.pid));
    fs.writeFileSync(file, "garbage");
    expect(claimSharedWorkdir(dir)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(String(process.pid));
    // Ours: kept, as it is.
    expect(claimSharedWorkdir(dir)).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toBe(String(process.pid));
    // pid 1 is running and is not this process.
    fs.writeFileSync(file, "1");
    expect(claimSharedWorkdir(dir)).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("1");
  });
});
