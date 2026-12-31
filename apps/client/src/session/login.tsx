// src/session/login.tsx -- the one route anyone may load without a session
//.  The Pages worker sends every sessionless route here,
// carrying where the visitor was going in `?next=`.
//
// Sign-in is GitHub's redirect and nothing else: "Continue with GitHub" sends
// the browser to the worker's /auth/github/start, GitHub sends it back to
// /auth/callback/github, and the worker -- not this page -- finishes the
// sign-in and sets the HttpOnly session cookie, so the server's token never
// reaches this page.  Whether the account may come in is the server's
// question (push access to the fleet's repositories), answered at the
// callback; a refusal comes back here as `?error=`.

import { useEffect, useState } from "react";
import { useSearch } from "wouter";
import { LoaderCircle } from "lucide-react";

import { Button } from "@clankerlabs/common/ui";
import { APP_NAME, LOGIN } from "@/copy/index.ts";
import { useApp, safeNext } from "../app/app-context.tsx";
import { Logo } from "../app/logo.tsx";

// GitHub's mark (lucide carries no brand icons).
function GithubMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-4 fill-current">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}

/** The worker's `/login?error=<code>`, worded; null for no error. */
function reasonOf(code: string | null): string | null {
  if (!code) return null;
  const words: Readonly<Record<string, string | undefined>> = LOGIN.errors;
  return words[code] || LOGIN.errors.failed;
}

export function Login() {
  const { me, config } = useApp();
  const params = new URLSearchParams(useSearch());
  const next = safeNext(params.get("next"));
  const [redirecting, setRedirecting] = useState(false);
  const code = params.get("error");
  const error = reasonOf(code);
  // GitHub said who this is, and this team does not know them: the way on is another account, or being added.
  const unknown = code === "access_required" || code === "no_repo_access";
  // The button waits until the server has said it can finish a redirect
  // sign-in (config is null until /auth/config answers).
  const pending = config === null;
  const ready = !!(config && config.github && config.github.web_flow === true);

  // The browser's back button can bring this page back from its memory exactly as it was left:
  // with the button spent ("Taking you to GitHub") and nothing going to happen. A page shown
  // again is a button ready again.
  useEffect(() => {
    const shown = () => setRedirecting(false);
    globalThis.addEventListener("pageshow", shown);
    return () => globalThis.removeEventListener("pageshow", shown);
  }, []);

  // A fresh document, through the worker's gate with the new cookie.
  const leave = (to: string) => globalThis.location.assign(to);
  const start = () => {
    setRedirecting(true);
    leave(
      `/auth/github/start?next=${encodeURIComponent(next)}${unknown ? "&account=other" : ""}`,
    );
  };

  return (
    <main
      className="flex h-full min-h-0 flex-col items-center justify-center overflow-y-auto p-6"
      data-testid="login"
    >
      <div className="relative flex w-full max-w-sm flex-col gap-6">
        <div className="flex flex-col items-center gap-3 text-center">
          <Logo className="size-16 rounded-(--radius-panel)" />
          <h1
            className="font-brand text-3xl tracking-wider"
            data-testid="wordmark"
          >
            {APP_NAME}
          </h1>
          <p className="eyebrow text-primary">{LOGIN.eyebrow}</p>
        </div>
        <div className="flex flex-col gap-4 rounded-(--radius-panel) border border-border border-t-[length:var(--panel-edge,2px)] border-t-[color:var(--panel-edge-color,var(--primary))] bg-card p-6">
          {me ? (
            <div className="flex flex-col gap-3" data-testid="login-signed-in">
              <p className="text-sm text-muted-foreground">
                {LOGIN.signedInAs}{" "}
                <span className="font-mono text-success">{`@${me.login}`}</span>
              </p>
              <Button data-testid="login-continue" onClick={() => leave(next)}>
                Continue
              </Button>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <p className="text-sm leading-relaxed text-muted-foreground">
                {LOGIN.body}
              </p>
              {error ? (
                <p
                  role="alert"
                  className="rounded-(--radius-control) border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive"
                  data-testid="login-error"
                >
                  {error}
                </p>
              ) : null}
              {!pending && !ready ? (
                <p
                  role="alert"
                  className="rounded-(--radius-control) border border-destructive/50 bg-destructive/10 p-3 text-sm text-destructive"
                  data-testid="login-unavailable"
                >
                  {LOGIN.unavailable}
                </p>
              ) : null}
              <Button
                size="lg"
                data-testid="login-github"
                onClick={start}
                disabled={redirecting || pending || !ready}
              >
                {redirecting || pending ? (
                  <LoaderCircle className="animate-spin" />
                ) : (
                  <GithubMark />
                )}
                {redirecting
                  ? LOGIN.redirecting
                  : pending
                    ? LOGIN.checking
                    : unknown
                      ? LOGIN.another
                      : error
                        ? LOGIN.again
                        : LOGIN.button}
              </Button>
            </div>
          )}
        </div>
      </div>
    </main>
  );
}
