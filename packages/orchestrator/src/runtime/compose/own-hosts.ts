import type { PodContainer } from "../../pod/model.js";

/** The names a namespace owner resolves itself, with where each one is: the machine, and the services that joined it. */
export function ownHosts(c: PodContainer): [name: string, at: string][] {
  return [
    ...(c.machineName
      ? [[c.machineName, "host-gateway"] as [string, string]]
      : []),
    ...(c.loopbackNames ?? []).map((n): [string, string] => [n, "127.0.0.1"]),
  ];
}
