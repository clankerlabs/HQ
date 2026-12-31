// The one Auth object (src/auth/object.ts), as every other part of this server reaches it.
import type { Env } from "../shared/env.ts";

export const authStore = (env: Pick<Env, "AUTH">) => env.AUTH.getByName("auth");
