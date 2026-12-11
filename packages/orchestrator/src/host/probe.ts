import * as net from "node:net";

/**
 * One TCP connect, from the machine the engine runs on, to tell whether a
 * public port answers. Used after a converge and after `host up` to say
 * whether the host's TCP/22 is still reachable from the internet while the
 * spec says it should be closed (providers/compute/hetzner.ts): the cloud
 * firewall is not visible from the host, so the runner is the one place
 * that can check it. `true` = a connection was accepted.
 */
export type ProbeTcp = (
  host: string,
  port: number,
  timeoutMs?: number,
) => Promise<boolean>;

export const defaultProbeTcp: ProbeTcp = (host, port, timeoutMs = 4_000) =>
  new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (open: boolean) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(open);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
