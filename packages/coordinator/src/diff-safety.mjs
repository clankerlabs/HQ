// What may leave a pod in a diff or a log line. A path that looks like a secret is listed with its
// counts and never diffed; credential-shaped text is redacted wherever it appears. Pure: no git, no
// file reads. The runner's log uses `redactText` (src/agent.mjs redactLine).

// A path whose content must never leave the pod, even as a diff: listed with
// its counts, its lines withheld.
const SECRET_PATH = /(^|\/)(\.env(\..*)?|\.npmrc|\.netrc|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|[^/]*\.(pem|key|p12|pfx|keystore|jks)|[^/]*credentials[^/]*|[^/]*secrets?\.[a-z]+)$/i;

/** True for a path whose content is withheld (`.env`, a private key, a credentials file). */
export function isSecretPath(p) {
  return SECRET_PATH.test(String(p ?? ""));
}

/** Credential-shaped text in anything that leaves the pod (a diff, a log line), redacted. */
export function redactText(s) {
  return String(s ?? "")
    .replace(/(Bearer\s+)[^\s"']+/gi, "$1[redacted]")
    .replace(/\b(cbt|ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{8,}/g, "$1_[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "sk-[redacted]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "AKIA[redacted]")
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]")
    .replace(/([?&](?:code|token|secret|state)=)[^&\s]+/gi, "$1[redacted]");
}
