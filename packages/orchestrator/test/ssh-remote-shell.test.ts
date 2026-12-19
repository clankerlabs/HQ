import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  defaultSshRunner,
  remoteShell,
  sshDestination,
} from "../src/transport/ssh.js";
import { HostSpecSchema } from "../src/schema/host.js";

/**
 * Every script the engine sends is written for root. A login that is not root
 * (the account cloud images give: `ubuntu`, `ec2-user`) runs the same script
 * through `sudo -n`, so a host is not limited to images that allow a root login.
 */
describe("the remote shell", () => {
  const oldPath = process.env.PATH;
  const dirs: string[] = [];
  afterEach(() => {
    process.env.PATH = oldPath;
    for (const d of dirs.splice(0))
      fs.rmSync(d, { recursive: true, force: true });
  });

  it("a login or an address that ssh would read as an option is refused, in the spec and at the call", () => {
    expect(sshDestination({ user: "ubuntu", host: "203.0.113.7" })).toBe(
      "ubuntu@203.0.113.7",
    );
    expect(sshDestination({ user: "root", host: "2001:db8::1" })).toBe(
      "root@2001:db8::1",
    );
    expect(() =>
      sshDestination({ user: "-oProxyCommand=id", host: "203.0.113.7" }),
    ).toThrow(/not a login name/);
    expect(() =>
      sshDestination({ user: "root", host: "-oProxyCommand=id" }),
    ).toThrow(/not a host name or an address/);
    expect(() => sshDestination({ user: "root", host: "a b" })).toThrow(
      /not a host name/,
    );
    const spec = (ssh: { address: string; user: string }) =>
      HostSpecSchema.safeParse({
        id: "dev",
        zone: "example.com",
        machine: { provider: "existing" },
        runtime: "compose",
        transport: { provider: "ssh", ssh },
      });
    const messages = (r: ReturnType<typeof spec>) =>
      r.success ? [] : r.error.issues.map((i) => i.message);
    expect(
      messages(spec({ address: "-oProxyCommand=id", user: "root" })),
    ).toContain("a host name or an IP address");
    expect(
      messages(spec({ address: "203.0.113.7", user: "-l root" })),
    ).toContain("a login name: letters, digits, `_`, `.` and `-`");
  });

  it("root pipes into bash; any other login pipes into non-interactive sudo", () => {
    expect(remoteShell("root")).toEqual(["bash", "-s"]);
    expect(remoteShell("ubuntu")).toEqual(["sudo", "-n", "-H", "bash", "-s"]);
  });

  it("EXECUTED against a stand-in ssh: the argv after user@host is the remote shell, and the script arrives on stdin", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-ssh-"));
    dirs.push(dir);
    const log = path.join(dir, "argv.log");
    fs.writeFileSync(
      path.join(dir, "ssh"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> ${log}\ncat > ${dir}/stdin.$$\ncat ${dir}/stdin.$$ >> ${dir}/stdin.log\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${dir}:${oldPath}`;
    await defaultSshRunner.run(
      {
        host: "h1",
        user: "root",
        privateKey: "k",
        hostKey: {
          alias: "h",
          line: "h ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA",
        },
      },
      "echo as-root",
    );
    await defaultSshRunner.run(
      {
        host: "h2",
        user: "ubuntu",
        privateKey: "k",
        hostKey: {
          alias: "h",
          line: "h ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA",
        },
      },
      "echo as-ubuntu",
    );
    const [root, ubuntu] = fs.readFileSync(log, "utf8").trim().split("\n");
    expect(root).toMatch(/ root@h1 bash -s$/);
    expect(ubuntu).toMatch(/ ubuntu@h2 sudo -n -H bash -s$/);
    expect(fs.readFileSync(path.join(dir, "stdin.log"), "utf8")).toBe(
      "echo as-rootecho as-ubuntu",
    );
  });
});
