import { mockMonitor, type FakeState } from "./pulumi-monitor.ts";

/** Generic fake provider state: every resource's id is `<name>-id` and its state is its inputs. */
const fakeState: FakeState = (type, name, inputs) => {
  // The Hetzner firewall's id is numeric on the wire, and the server component parses it.
  if (type === "hcloud:index/firewall:Firewall")
    return { id: "4242", state: inputs };
  // The provider assigns the server's address; the mock hands out a documentation one.
  if (type === "hcloud:index/server:Server")
    return {
      id: `${name}-id`,
      state: { ...inputs, ipv4Address: "203.0.113.7" },
    };
  // A generated value: deterministic per name, so a derived key is stable across a test.
  if (type === "random:index/randomPassword:RandomPassword")
    return {
      id: `${name}-id`,
      state: { ...inputs, result: `fake-${name}-0123456789abcdefghij` },
    };
  // The provider mints the widget's keys.
  if (type === "cloudflare:index/turnstileWidget:TurnstileWidget")
    return {
      id: `${name}-id`,
      state: {
        ...inputs,
        sitekey: `0x-site-${name}`,
        secret: `0x-secret-${name}`,
      },
    };
  return { id: `${name}-id`, state: inputs };
};

export const installMocks = () => mockMonitor("orchestrator-test", fakeState);
