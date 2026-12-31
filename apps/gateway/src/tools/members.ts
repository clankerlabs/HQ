// Seeing people out of the tools server this host runs, and making this gateway's managers admins there: what its first
// administrator (src/tools/admin.ts) does.
import { isObject } from "@clankerlabs/common/core/values";
import { at, list } from "../shared/json.ts";
import { toolsAdminEmail, toolsAdminPassword, toolsCall } from "./admin.ts";
import { memberEmail, type ToolsSettings } from "./settings.ts";

/** Signed in there as its administrator. */
export interface AdminSession {
  /** They are not a member there afterwards, or this throws. */
  remove(member: string): Promise<void>;
  /** A manager is an admin there afterwards. Nobody is ever made less than they are: that is the admins' to say. */
  promote(member: string): Promise<void>;
  end(): Promise<void>;
}

export async function adminSession(
  settings: ToolsSettings,
): Promise<AdminSession> {
  const call = (path: string, more: { body?: unknown; cookie?: string } = {}) =>
    toolsCall(
      (url, init) => settings.server.fetch(url, init),
      settings.origin,
      settings.origin,
      path,
      more,
    );
  const signedIn = await call("/api/auth/sign-in/email", {
    body: {
      email: toolsAdminEmail(settings.publicOrigin),
      password: await toolsAdminPassword(settings.secret),
    },
  });
  if (!signedIn.ok)
    throw new Error(
      `the tools server refused its administrator (${signedIn.status})`,
    );
  const { cookie } = signedIn;
  const organizationId = at(
    (await call("/api/auth/organization/list", { cookie })).data,
    0,
    "id",
  );
  if (typeof organizationId !== "string")
    throw new Error("the tools server has no organization");
  return {
    async remove(member) {
      const gone = await call("/api/auth/organization/remove-member", {
        cookie,
        body: {
          memberIdOrEmail: memberEmail(settings, member),
          organizationId,
        },
      });
      if (!gone.ok && at(gone.data, "code") !== "MEMBER_NOT_FOUND")
        throw new Error(
          `the tools server did not remove the member (${gone.status})`,
        );
    },
    async promote(member) {
      const query = new URLSearchParams({
        organizationId,
        filterField: "role",
        filterValue: "member",
        filterOperator: "eq",
        limit: "1000",
      });
      const { data } = await call(
        `/api/auth/organization/list-members?${query}`,
        { cookie },
      );
      const found = list(at(data, "members")).find(
        (m) => at(m, "user", "email") === memberEmail(settings, member),
      );
      if (!isObject(found)) return;
      const made = await call("/api/auth/organization/update-member-role", {
        cookie,
        body: { memberId: found.id, role: "admin", organizationId },
      });
      if (!made.ok)
        throw new Error(
          `the tools server did not make the member an admin (${made.status})`,
        );
    },
    async end() {
      await call("/api/auth/sign-out", { cookie, body: {} });
    },
  };
}
