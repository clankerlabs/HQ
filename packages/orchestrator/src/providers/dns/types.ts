/** What a publish or a removal changed, per record name. */
export interface ContainerDnsResult {
  created: string[];
  adopted: string[];
  updated: string[];
  unchanged: string[];
  deleted: string[];
  /** Under a name we wanted or wanted gone, but not ours and not adoptable — reported, untouched. */
  refused: { name: string; comment: string; type: string }[];
}

/** What a name points at: the ingress's answer. A tunnel is a proxied CNAME; a host serving the web itself is an unproxied A record at its address. */
export interface DnsTarget {
  type: "CNAME" | "A";
  content: string;
  proxied: boolean;
}
