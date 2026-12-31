// What signing in and staying signed in can fail with.
import { Refused } from "../shared/http.ts";

/** Who a GitHub account is: its login in lower case, and the number that stays when the login is renamed. */
export interface Person {
  readonly login: string;
  readonly github_id: number;
}

interface About {
  /** The person, when they are known although the answer is no. */
  readonly who?: Person;
  /** Why it failed for them: a gate said no, or nobody could say. Only a gate's no makes someone a guest of a board. */
  readonly because?: "refused" | "unanswered";
}

/** What a sign-in, or a credential, is refused with. */
export class AuthError extends Refused {
  readonly who: Person | undefined;
  readonly because: About["because"];
  constructor(status: number, code: string, detail: string, about: About = {}) {
    super(status, code, detail);
    this.who = about.who;
    this.because = about.because;
  }
}
