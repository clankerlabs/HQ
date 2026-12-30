import type { HostSpec } from "../../schema/host.js";
import type { ExecContext, ExecIdentity, ExecMachine } from "./exec.js";

/**
 * A machine that something other than the engine's own stack holds: a program of the owner's
 * (`machine.provider: exec`) or a Terraform folder (`machine.provider: terraform`). The engine asks it for the
 * machine and its address before every verb that reaches the machine (host/engine.ts), and these are the
 * questions. Each provider's module answers them; nothing else knows which one it is.
 */
export interface HandOver {
  /** What holds the machine, as a message names it (`the program behind machine.exec`). */
  readonly holder: string;
  /** What gives the host a machine when the holder has none, as a message says it (`` `host up` makes it ``). */
  readonly whenNone: string;
  /** Read-only: can the holder be reached? Never creates or bills anything. */
  doctor(ctx: ExecContext): Promise<{ message?: string }>;
  /** `host up` alone: this host's machine, made if there is none and the holder makes machines. Idempotent. */
  acquire(ctx: ExecContext): Promise<ExecMachine>;
  /** This host's machine as it is now, or undefined when there is none. Makes nothing. */
  resolve(ctx: ExecContext): Promise<ExecMachine | undefined>;
  /** Every machine of this host that `host down` must give back (none when the machine is not HQ's to remove). */
  list(ctx: ExecContext): Promise<ExecIdentity[]>;
  /** Remove exactly the machine this identity names. */
  release(ctx: ExecContext, identity: ExecIdentity): Promise<void>;
  /** The spec with the holder's own credentials taken out: what the rest of the host still needs a secret for. */
  withoutEnv(spec: HostSpec): HostSpec;
}
