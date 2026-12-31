import { mockMonitor, type FakeState } from "./pulumi-monitor.ts";

/** Fake provider state so outputs the program reads (`ipv4Address`, tunnel `id`) resolve. */
const fakeState: FakeState = (type, name, inputs) => {
  const id = `${name}-id`;
  switch (type) {
    case "hcloud:index/server:Server":
      return {
        id: "12345678",
        state: { ...inputs, ipv4Address: "203.0.113.10" },
      };
    case "hcloud:index/firewall:Firewall":
      return { id: "987", state: inputs };
    case "cloudflare:index/zeroTrustTunnelCloudflared:ZeroTrustTunnelCloudflared":
      // The tunnel a gateway cluster shares is a second tunnel: its own id, so a record that points at it can be told from one that points at the host's.
      return {
        id:
          name === "host-gateway-tunnel"
            ? "5e9a3b7c-gateway-tunnel-id"
            : "0d7f1c2a-tunnel-id",
        state: inputs,
      };
    case "aws:ec2/instance:Instance":
      return {
        id: "i-0123456789abcdef0",
        state: { ...inputs, publicIp: "198.51.100.200" },
      };
    case "aws:ec2/eip:Eip":
      return {
        id: "eipalloc-1",
        state: { ...inputs, publicIp: "203.0.113.77" },
      };
    case "aws:ec2/securityGroup:SecurityGroup":
      return { id: "sg-0123", state: inputs };
    case "random:index/randomBytes:RandomBytes":
      return {
        id,
        state: {
          ...inputs,
          base64: "bW9jay1yYW5kb20tYnl0ZXMtMzItbG9uZy1zdHJpbmc=",
        },
      };
    default:
      return { id, state: inputs };
  }
};

export const installMocks = () =>
  mockMonitor("hq-host", fakeState, (args) =>
    args.token === "aws:ssm/getParameter:getParameter"
      ? { value: `ami-from(${String(args.inputs.name)})` }
      : args.token === "docker:index/getRegistryImage:getRegistryImage"
        ? {
            name: args.inputs.name,
            sha256Digest: `sha256:digest-of(${String(args.inputs.name)})`,
          }
        : args.token === "docker:index/getRemoteImage:getRemoteImage"
          ? { id: `sha256:id-of(${String(args.inputs.name)})` }
          : {},
  );
