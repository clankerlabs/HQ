/** The tag every record this framework writes carries, so a sweep can tell ours from anyone else's. */
export const MANAGED_BY = "managed-by=hq/infra";

export function recordComment(app: string, stage: string): string {
  return `${MANAGED_BY} app=${app} stage=${stage}`;
}

/**
 * The suffix a Worker that owns Durable Objects puts on its script's logical name.
 * The deploy policy reads it from a diff (which carries only a type and a name) to
 * treat the script's storage as data: deleting or replacing it needs a named approval.
 */
export const DURABLE_SCRIPT_SUFFIX = "-script-durable";
