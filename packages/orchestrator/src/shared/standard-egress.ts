// The engine's own HTTP calls (a state bucket, a cloud's API) use the proxy and the certificate
// authority the process was started with, through the standard variables: HTTPS_PROXY, HTTP_PROXY
// and NO_PROXY, and one CA file. Node reads them only when it starts: its fetch follows the proxy
// variables with NODE_USE_ENV_PROXY=1, and trusts an added CA from NODE_EXTRA_CA_CERTS. So when the
// proxy variables or SSL_CERT_FILE are set and Node was not started to read them, the entrypoint
// starts the engine once more with these set. Nothing names a vendor; the infrastructure binary
// and the tools the engine runs read the same variables themselves.

const PROXY = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

// Node marks its proxy agent experimental on the first request of every process that uses it: the
// warning says nothing to a person, so the engine and every Node process it starts are told not to
// print it (NODE_OPTIONS is what reaches those children).
const QUIET = "--disable-warning=UNDICI-EHPA";

/** The variables to start the engine again with, or null when Node already reads what is set. */
export function egressRestart(
  env: NodeJS.ProcessEnv,
): Record<string, string> | null {
  const add: Record<string, string> = {};
  if (PROXY.some((n) => env[n]) && env.NODE_USE_ENV_PROXY === undefined) {
    add.NODE_USE_ENV_PROXY = "1";
    const options = (env.NODE_OPTIONS ?? "").trim();
    add.NODE_OPTIONS = options ? `${options} ${QUIET}` : QUIET;
  }
  if (env.SSL_CERT_FILE && env.NODE_EXTRA_CA_CERTS === undefined)
    add.NODE_EXTRA_CA_CERTS = env.SSL_CERT_FILE;
  return Object.keys(add).length ? add : null;
}
