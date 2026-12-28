# The first week of a host owner

For the person who owns a host: what to set up before the first `host up`, what to check once a pod runs,
and how to get back in when the way in is closed. [The quickstart](quickstart.md) gets one pod running;
this page is what comes after it, in the order it comes.

## Before the first `host up`: build the images, seed the secrets

**A host on this machine** (`--profile docker`, experimental) skips most of this page: `hq host images --host
<id>` builds the images on the machine, there is no bucket, no token and no ssh key, and the state and the stored
secrets stay in your config folder, which is the one thing to back up. With a `gateway:` block it needs two things,
the GitHub App and the broker key below; without one it needs nothing. Its first week is short: `host up`, your own
container, and [what it does not do yet](known-limits.md#a-host-on-this-machine). The rest of this page is for a
host on a server.

**Build your images first.** A host runs two images, `factory-base` and `factory-gateway`, and the project
publishes neither: your HQ builds them with its own `Images` workflow into your own registry, private by default.
Run that workflow once from the default branch, and name its namespace in the host spec as `image.namespace`
([Build your images first](quickstart.md#build-your-images-first)). A host that comes up before the images exist
has nothing to pull.

**Seed the secrets.**

A host keeps its secrets in the orchestrator's own encrypted store, beside its state, in a bucket in your own
account (`state.provider: orchestrator` and `secrets.provider: orchestrator`, [host specs](hosts.md#secrets)).
Nothing is committed to any repository. The host spec names every credential as `secret:NAME`, and the engine
reads the whole set from the store on the runner. One credential opens the store: `REPLICATOR_STATE_TOKEN`, a
token scoped to the account that holds the state bucket. Treat it as the root credential of the host, because
whoever can read the bucket can read every secret stored beside the state.

Set one name per call, with the value on **standard input**, never as an argument:

```bash
export REPLICATOR_STATE_TOKEN=...        # the token that opens the state bucket
printf '%s' "$VALUE" | hq secrets set NAME --host <id>
hq secrets list --host <id>      # names only, never a value
```

`secrets set` overwrites, so running it again with the same value is harmless. A value that belongs to one
developer is `secrets set NAME --developer <login>`. Never ask for a value in a chat and never print one.

What to set for a host on the default path (machine, edge and private network from one provider each).
`hq plan host <id>` prints the list your own spec needs, with a reason for each name:

| Name                                                   | Before the first `host up`                | What it is                                                                                                                                                                     |
| ------------------------------------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hetznerToken`                                         | yes                                       | The server provider's project API token                                                                                                                                        |
| `cloudflareApiKey`                                     | yes                                       | The edge provider's API token: tunnel edit and zone DNS edit                                                                                                                   |
| `tailscaleOAuthClientId`, `tailscaleOAuthClientSecret` | yes                                       | The private network's OAuth client (scopes `auth_keys` write and `devices` write)                                                                                              |
| `ghcrPullToken`                                        | only for private images                   | A registry token with `read:packages` (`image.pull`)                                                                                                                           |
| `gatewayAppId`, `gatewayAppPrivateKey`                 | yes, with a `gateway:` block              | The GitHub App: its App ID, and its private key as the `.pem` file on standard input                                                                                           |
| `gatewayBridgeSecret`                                  | yes, with a `gateway:` block              | The key every pod's broker capability is signed under. Mint it: `hq secrets rotate GATEWAY_BROKER_SECRET --host <id> --yes`                                                    |
| `gatewayGithubClientId`, `gatewayGithubClientSecret`   | optional, stored by `hq setup github-app` | The OAuth app for sign-in, stored with the App's own values: the client id for the device flow, the secret for the browser app; unset, people sign in with a GitHub token only |
| `gatewayConnectKey`                                    | optional                                  | Only for Connect from the app; `hq host up` makes it for a host with `gateway.tools`. Generate it: `hq secrets rotate GATEWAY_CONNECT_KEY --host <id> --yes`                                                                          |
| `gatewayEdgeSecret`                                    | optional                                  | Only for the per-visitor web sign-in limit. Generate it: `hq secrets rotate GATEWAY_EDGE_SECRET --host <id> --yes`; the app's Pages project holds the same value               |
| `hostSshPrivateKey`, `hostSshPublicKey`                | minted by `host up`                       | The host's root key. The first `host up` mints the pair on the runner and stores both halves                                                                                   |

Two things are never seeded. The tunnel's secret is generated by the host program and is stable across runs.
The gateway's plain settings (its hostname, image tag, lifetimes) are not secrets: they are `gateway.*` fields
of the host spec, and who may sign in is anyone who can push to a repository of the fleet.

A host that uses other providers needs other names, and a server you already run with `access.provider: none` needs
neither the cloud provider's nor the private network's ([which secrets a host needs](hosts.md#which-secrets-a-host-needs)).

## The first week, in order

1. **`hq plan host <id>`.** A preview of what `host up` would create, with every secret it needs
   resolved first. It fails closed when it would delete a DNS record you did not name.
2. **`hq host up --host <id>`.** Creates the host and its records and sets it up. The first run applies
   the cloud firewall with ssh open for the one converge that joins the host to your private network, then
   closes it again and fails if it still answers.
3. **`hq host diagnostics --host <id>`.** A read-only look at the tunnel, the reverse proxy and the
   gateway. Read it once while everything works, so you know what well looks like.
4. **One pod, yours first.** Run `provision` for yourself and open the app ([the quickstart](quickstart.md#your-first-ten-minutes)).
   Pin the host key the card prints before you first connect.
5. **The private network's policy.** Set it now: [Known limits](known-limits.md#the-private-networks-policy-is-yours-to-set).
   Until you do, only a pod's own egress rule keeps it off your network.
6. **A ruleset on the default branch of every repository a pod can write**, so that agents land work through a
   pull request ([Keeping agents off your trunk](byoc.md#keeping-agents-off-your-trunk)).
7. **A copy of the gateway's data, and a restore you have tried** ([Backing up and restoring the gateway](known-limits.md#backing-up-and-restoring-the-gateway)).
8. **The sizes.** Set `pods.max`, `pods.memoryOvercommit` and `pods.minFreeGib` once you know what a pod costs on
   this server ([the size of a host](known-limits.md#the-size-of-a-host)).
9. **Then the team.** Each person runs `provision` once. `fleet-sync` keeps every pod converged with the fleet
   file, and never restarts a running container.

## Break-glass: the way back in to a host

The host keeps its ssh closed to the world. The runner and you reach it over your private network, and three
things can stand in the way of that path:

- **The private network itself.** The host's device is offline or its key has expired, or the network's policy no
  longer lets the runner's tag reach the host's tag on port 22.
- **The host's own firewall table** (`orchestrator_host`, [host specs](hosts.md#machine-runtime-transport)): a rule that refuses the
  very connection you need.
- **The cloud's firewall.** The engine owns it and closes everything but ICMP.

### The table cannot strand a converge

The table is loaded at the end of a converge, under a transient timer. Five minutes later the timer deletes the
table and its saved copy, unless a fresh connection reached the host with the table in force and cancelled it.
So a rule that locks the host out opens itself again after at most five minutes, with nothing for you to do. If a
converge died after loading, wait the five minutes and run `hq host converge` again.

To check by hand over a session you still hold: `systemctl list-timers orchestrator-firewall-rollback.timer` shows
the timer, and `nft list table inet orchestrator_host` shows what is loaded.

### The private network is down

1. Find the cause on the network's admin page: the host's device offline, a key expired, or a policy edit that
   removed the rule for the runner's tag. Fix it there. `hq setup tailnet-policy --host <id> --check`
   reads the live policy and prints what is missing.
2. If the host's device has to join again, run `hq host up` from a runner that can reach the host. It
   applies the cloud firewall with port 22 open for the one converge that joins the device, then closes it.
   **Opening 22 yourself is the last resort**, because it puts the host's ssh on the internet for as long as it
   is open.
3. If no runner can reach it, use the cloud's own console (a serial console or the provider's rescue mode) with
   your cloud account's login. The engine holds no second way in, by design. In rescue mode, mount the disk, read
   `/etc/orchestrator/host.nft` and delete it, and remove `/etc/ssh/sshd_config.d/00-orchestrator.conf` only if
   sshd's settings are what locked you out. Reboot, then converge.

### Closing the host again

`hq host up` and `hq host converge` both look at the host's public port 22 on every run.
If it is open and the host is reachable over your private network, the run applies the closed firewall and fails
if 22 still answers. If it is open and the host is not reachable over the private network, the run **fails on
purpose** and names the address, because closing it would strand the host. After a break-glass session, restore
the private network path first, then run `hq host converge`: it closes 22, reloads the table and tests it
from a container.

A host rebuilt outside `host up`, or a server you already run whose machine was reinstalled, is refused until you run
`hq host trust --host <id>` ([the host's ssh host key](hosts.md#the-hosts-ssh-host-key)).

### What to write down

Record the cause and the time in the host's own repository. Nothing here changes a stored secret, so nothing
needs rotating. If you pasted a key into a console session, rotate it: `hq secrets set <name>`.
