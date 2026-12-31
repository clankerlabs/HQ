/**
 * Hostnames for one stage of one zone: the production stage owns the apex and
 * its plain subdomains; every other stage is flat-dash, so a certificate and a
 * DNS record never need a second level (`api-next.example.com`, not
 * `api.next.example.com`).
 */
export interface HostnameRules {
  /** The stage that owns the apex. Default `production`. */
  production?: string;
  /** The label a non-production stage adds, by stage name. Default: the stage name itself. */
  labels?: Record<string, string>;
}

export function hostnames(
  zone: string,
  stage: string,
  rules: HostnameRules = {},
): (sub?: string) => string {
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(zone))
    throw new Error(`hostnames: \`${zone}\` is not a DNS zone`);
  const prod = rules.production ?? "production";
  const label = rules.labels?.[stage] ?? stage;
  return (sub = "") => {
    if (sub && !/^[a-z0-9-]+$/.test(sub))
      throw new Error(`hostnames: \`${sub}\` is not one DNS label`);
    if (stage === prod) return sub ? `${sub}.${zone}` : zone;
    return `${sub ? `${sub}-` : ""}${label}.${zone}`;
  };
}
