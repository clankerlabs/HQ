import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFile } from "node:child_process";

/**
 * Mint the host root keypair ON THE RUNNER. `ssh-keygen -t ed25519`, in a
 * 0700 temp dir that is removed in `finally`, so the private half exists on
 * disk for exactly one call and then only in the secrets provider
 * (host/engine.ts `ensureHostKeypair`). Node's `crypto.generateKeyPair`
 * cannot write the OpenSSH private-key container for ed25519 (only PKCS#8,
 * which `ssh` does not read for that curve), so the binary every runner
 * image ships is the implementation.
 *
 * A seam, not a module-level call: tests inject a fake and never fork.
 */
interface Keypair {
  /** The OpenSSH private key, PEM-ish text including the trailing newline. */
  privateKey: string;
  /** One `ssh-ed25519 AAAA… <comment>` line, no trailing newline. */
  publicKey: string;
}

export type Keygen = (comment: string) => Promise<Keypair>;

export const defaultKeygen: Keygen = async (comment) => {
  if (!/^[A-Za-z0-9_.@-]+$/.test(comment))
    throw new Error(`ssh key comment \`${comment}\` is not a plain token`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-keygen-"));
  const file = path.join(dir, "key");
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(
        "ssh-keygen",
        ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", file],
        (err, _stdout, stderr) => {
          if (err)
            reject(new Error(`ssh-keygen failed: ${stderr || err.message}`));
          else resolve();
        },
      );
    });
    return {
      privateKey: fs.readFileSync(file, "utf8"),
      publicKey: fs.readFileSync(`${file}.pub`, "utf8").trim(),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
