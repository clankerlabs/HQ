# gateway on workerd, for running the server without the CLI:
#
#   workerd serve workerd.capnp -d objects=/abs/path/to/data --socket-addr http=127.0.0.1:9876
#
# `gateway-server serve` renders the same config with the paths, port, sign-in and
# timing settings filled in (see lib/serve.mjs), and only it can also serve the
# web app (GATEWAY_APP_DIR: a second socket and its services). This one runs in open mode:
# set GATEWAY_AUTH to "github" and the GATEWAY_GITHUB_* bindings for sign-in.
using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "gateway", worker = .gateway),
    # The directory for the SQLite databases. Pass it with -d.
    (name = "objects", disk = (writable = true)),
    (name = "internet", network = (allow = ["public"], tlsOptions = (trustBrowserCas = true))),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:9876", http = (), service = "gateway"),
  ],
);

const gateway :Workerd.Worker = (
  modules = [
    # The server's bundle, built from src/ by scripts/build.mjs (`pnpm run build`).
    (name = "gateway.js", esModule = embed "dist/gateway.js"),
  ],
  compatibilityDate = "2026-01-01",
  compatibilityFlags = ["nodejs_compat"],
  durableObjectNamespaces = [
    (className = "Workspace", uniqueKey = "gateway-workspace", enableSql = true),
    (className = "Auth", uniqueKey = "gateway-auth", enableSql = true),
    (className = "BoardObject", uniqueKey = "gateway-board", enableSql = true),
    (className = "BoardRegistry", uniqueKey = "gateway-board-registry", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "objects"),
  globalOutbound = "internet",
  bindings = [
    (name = "WORKSPACE", durableObjectNamespace = "Workspace"),
    (name = "AUTH", durableObjectNamespace = "Auth"),
    (name = "BOARD", durableObjectNamespace = "BoardObject"),
    (name = "BOARD_REGISTRY", durableObjectNamespace = "BoardRegistry"),
    (name = "GATEWAY_AUTH", text = "open"),
    # (name = "GATEWAY_GITHUB_CLIENT_ID", text = "<OAuth app client id, device flow enabled>"),
    # (name = "GATEWAY_GITHUB_ORG", text = "<org,org,...: an active member of any one may sign in>"),
    # (name = "GATEWAY_BOARD_TEAMS", text = "<board=org/team-slug,...: a board used only by the members of a GitHub team>"),
    # (name = "GATEWAY_BOARD_GUESTS", text = "<board=login,login;board=login: logins no gate admits that may use that one board>"),
    # (name = "GATEWAY_GITHUB_REPOS", text = "<owner/name,...: push access to one admits>"),
    # (name = "GATEWAY_GITHUB_APP_ID", text = "<GitHub App id>"),
    # (name = "GATEWAY_GITHUB_APP_KEY", fromEnvironment = "GATEWAY_GITHUB_APP_KEY"),
    # (name = "GATEWAY_BROKER_SECRET", fromEnvironment = "GATEWAY_BROKER_SECRET"),
    # (name = "GATEWAY_BROKER_SECRET_PREVIOUS", fromEnvironment = "GATEWAY_BROKER_SECRET_PREVIOUS"),
    # (name = "GATEWAY_CONNECT_SERVERS", text = "<JSON: the OAuth servers a person may connect, see src/connect.js>"),
    # (name = "GATEWAY_CONNECT_KEY", fromEnvironment = "GATEWAY_CONNECT_KEY"),
    # (name = "GATEWAY_IDENTITY_ID", text = "<this gateway's name for its peers>"),
    # (name = "GATEWAY_IDENTITY_KEY", fromEnvironment = "GATEWAY_IDENTITY_KEY"),
    # (name = "GATEWAY_PEERS", text = "<JSON: the gateways this one talks to, see lib/peers/config.mjs>"),
    # (name = "GATEWAY_BOARD_PEERS", text = "<JSON: board to the peer teams that may use it>"),
    # (name = "GATEWAY_TOOLS_ORIGIN", text = "<https address of the tools server this host runs, see src/tools.js>"),
    # (name = "TOOLS", service = "tools"), with (name = "tools", external = (address = "<host:port>", http = ())) among the services
    # (name = "GATEWAY_TOOLS_SECRET", fromEnvironment = "GATEWAY_TOOLS_SECRET"),
  ],
);
