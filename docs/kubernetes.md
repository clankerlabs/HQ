# Pods on a cluster

`runtime: kubernetes` runs each pod as a set of objects in a Kubernetes cluster you already have. This page says
what a pod becomes on a cluster, how the engine declares it, and what is not built yet.

**State of this release.** The objects a pod becomes, the stages that declare them, and the `kube` transport that
runs a command in a container, reads its log and waits for it over the cluster's API are built and tested (the
transport against a fake API server). No verb provisions a pod on a cluster yet, so every verb still refuses a host
with `runtime: kubernetes`, and says why. Use `runtime: compose` on a machine with `Docker` until then. The gateway
is declared the same way ([below](#the-gateway)); it has not run on a cluster yet, and no verb reaches it yet:
the objects are declared and mock-tested, and `host up` on a cluster host does not call them until the kubernetes
converge is wired.

## What a pod becomes

The engine reads one portable description of a pod (the same one the Compose runtime reads) and writes it as
Kubernetes objects:

| In the pod                                                    | On the cluster                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The pod                                                       | One namespace, `<host>-<pod>`, every object labelled `app.kubernetes.io/managed-by: hq`, `part-of: <host>`, `instance: <pod>`                                                                                                                                                          |
| The containers that share the network (`net` and each member) | The containers of ONE Pod: a StatefulSet of one replica, named for `net`                                                                                                                                                                                                               |
| A member with `pod.isolated`, the egress proxy                | Its own Pod, its own StatefulSet                                                                                                                                                                                                                                                       |
| `net`, which the members wait for, healthy                    | A native sidecar (an init container that keeps running) with its health check as the startup probe, so the members start after it                                                                                                                                                      |
| A container that runs once                                    | An init container                                                                                                                                                                                                                                                                      |
| `repo-data` and every named volume                            | A PersistentVolumeClaim of the namespace (`ReadWriteOnce`, 10 GiB unless the host says otherwise)                                                                                                                                                                                      |
| A file or folder the engine writes, mounted read-only         | A key of the container's `<container>-files` Secret, mounted at the same path                                                                                                                                                                                                          |
| An env file, a value by reference                             | The container's `<container>-env` and `<container>-refs` Secrets. No secret value is ever in a Pod spec                                                                                                                                                                                |
| A memory and CPU ceiling                                      | The container's requests and limits, both the same                                                                                                                                                                                                                                     |
| Capabilities, no new privileges, devices, sysctls             | The container's security context, a host device volume, the Pod's sysctls                                                                                                                                                                                                              |
| A health check                                                | A readiness probe                                                                                                                                                                                                                                                                      |
| Each routed port                                              | A port of its Pod's Service and a Gateway API `HTTPRoute` on the host's Gateway, gated by a forward-auth middleware where the host's routes are gated. A gated route's sign-in callback goes to the gateway's Service in the host's namespace, which grants it with a `ReferenceGrant` |
| Inner `Docker` (`features.innerDocker`)                       | The cluster's RuntimeClass for it (`sysbox`). A cluster with none refuses the pod, naming the container and what to install                                                                                                                                                            |
| The egress proxy                                              | Its own Pod and Service; the members resolve names through it                                                                                                                                                                                                                          |
| The tailnet sidecar                                           | Unchanged: it is `net`, with its state on the `tailscale-state` claim                                                                                                                                                                                                                  |

Values the API would expand (`$(NAME)` in an env value, a command or its arguments) are written so that nothing
is expanded: what the dev-container file says is what the container gets.

### Addresses

On `Docker`, the egress proxy and an isolated member have fixed addresses on the pod's own network. On a cluster
an address belongs to a Service, so a fixed address of the pod is the address of its container's Service:

- the resolvers that name it, and every file, env file and env value another container reads that names it, carry
  the Service's cluster IP, known once the Service exists (the Services are declared first). That includes
  `net`'s lockdown (`FACTORY_EGRESS_PROXY_IP`, `FACTORY_POD_JUMP_TARGETS`, the management URL): on a cluster it
  admits the proxy's Service and the isolated members' Services, and no address of a `Docker` network is left in
  any object;
- the egress network's own range (`FACTORY_EGRESS_SUBNET`) has no counterpart on a cluster: it becomes the
  proxy's Service alone, `<cluster IP>/32`, the one place on it a member may reach;
- in the container's own files an address with a port (a socket it binds, `<address>:<port>`) becomes every
  address of its Pod, `0.0.0.0:<port>`.

### Network policies

Each pod's namespace starts with a policy that denies everything in and out, then allows what the pod says:

| Policy            | Allows                                                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default-deny`    | Nothing: every Pod of the namespace, in and out                                                                                                                                           |
| `within-pod`      | The Pods of the namespace to reach each other                                                                                                                                             |
| `from-front-door` | The host's front door (its namespace) to reach the Pods a route points at                                                                                                                 |
| `cluster-dns`     | The cluster's DNS, for a Pod that resolves through it (not one that resolves through the proxy)                                                                                           |
| `way-out`         | Any address but the cloud's metadata service (`169.254.0.0/16`, `fd00:ec2::254/128`, `fe80::/10`) and the cluster's own ranges (`clusterRanges`), for a Pod on a network that reaches out |

With the egress proxy, the members resolve through it, and an isolated member's only way out is the proxy.

The way out is out: it never reaches the metadata service (a node's instance credentials on EKS, GKE and AKS), as
the Compose runtime's host firewall never lets a container reach it. Given the cluster's Pod and Service ranges
(the stage's `clusterRanges`, for example `10.244.0.0/16` and `10.96.0.0/12`) it also reaches no other Pod or
Service of the cluster, nor the API server on its Service address. Only the metadata ranges are excepted without
them: no host spec key supplies the ranges yet (the verbs that read a cluster's host spec are not built), and the
engine cannot read them from the API itself.

### Secrets reach the Pod when they change

Files mounted from a Secret by `subPath`, and env read from a Secret, are read when the container starts, and
Kubernetes never refreshes them. So each workload's Pod template carries the version of every Secret it reads
(`hq/secret-versions`, from the API's own `resourceVersion` of each, never a hash of a value): a provision or sync
that rotates a secret, changes an env file or rewrites the pod's files changes the template, and the StatefulSet
replaces its Pod, as a Compose container is replaced when its env changes.

## The stages

Every object is declared as a resource of a stage, with the Kubernetes provider of the infrastructure engine
the rest of the host uses, so a preview names each object and a removal takes each one away:

- **the pod's stage**, `<host>-<pod>`: its namespace, policies, claims, Secrets, workloads, Services and routes.
  A provision applies it; the time the apply took is printed beside it. A teardown applies the namespace and the
  claims alone, so everything else goes. When the pod keeps its volumes (`teardown.preserveVolumes`, the default)
  it stops there: the stage still holds the namespace and the claims, so the next provision updates them (the
  cluster still has them, and the provider refuses to create what exists) and `purge` finds them and deletes
  them with the stage;
- **the front door's stage**, `<host>-front-door`: the host's namespace (`<host>-system`), the Gateway API's
  resource definitions (standard channel, v1.7.0) and `Traefik`'s (v3.8.3), each a release file pinned by its
  SHA-256 and refused when the bytes differ (the Gateway API's file also holds an admission policy,
  `safe-upgrades.gateway.networking.k8s.io`, which binds the whole cluster and is left for its owner to add), and the front door of `packages/orchestrator/host/k8s/front-door.yaml`:
  `Traefik` as the Gateway API controller (pinned by digest, the same image the Compose runtime runs), its
  GatewayClass and the one Gateway (`hq`) every pod's routes attach to. The Gateway takes routes only from the
  host's own pods, and `Traefik` serves only the objects labelled `app.kubernetes.io/part-of: <host>` (its
  GatewayClass and Middlewares), never an IngressRoute or Middleware of another tenant of the cluster. On a kind
  cluster, `Traefik`'s web port is bound to the node's port the machine publishes.

  **The resource definitions are the cluster's, not the host's.** They are cluster-wide, and another host, another
  controller (GKE ships the Gateway API; `Traefik`, Envoy Gateway and Cilium bring theirs) or the cluster itself may
  hold them. The stage declares them through a provider that adopts a definition already there, and keeps them on
  the cluster when it is removed: a second host on the same cluster does not collide, and `host down` never takes
  away the routes and middlewares of every namespace with them. A definition another manager holds at other
  values is refused by the API's own conflict; the engine does not overwrite it.

The engine reaches the cluster with the standard kubeconfig: the one file `KUBECONFIG` names, else
`~/.kube/config`, and the context of `transport.kube.context` (else the file's current one). Its path is in the
stage's input, its contents never are. It is refused, with the reason, when there is none, when `KUBECONFIG` lists
more than one file (kubectl merges them, the provider reads one: `kubectl config view --flatten`), when the
context does not exist, and when the context's user signs in by running a program (`exec`, for example `aws eks
get-token`) or an auth plugin (`auth-provider`): that is a program the engine would run inside its stage, so it
runs only when the host says so (`transport.kube.allowExecPlugins: true`).

A cluster that does not answer (an expired token, a VPN down, the wrong `KUBECONFIG`) fails the run and leaves the
stage's state as it is. Only a removal the caller says is of a cluster that is gone drops what the stage holds. The Kubernetes provider's plugin is pinned with the engine's other providers; for a cluster,
`hq egress hosts` will list its download host (`get.pulumi.com`) and the hosts of the pinned definitions
(`github.com`, `raw.githubusercontent.com`) once the runtime is built.

## The `kube` transport

`transport.provider: kube` is how the engine acts on a pod once the cluster holds it: a command in a container
(`pods/exec`), a container's log, an attach, and the wait for a pod to be ready. Everything goes over the
cluster's HTTPS API with the credentials of the kubeconfig; there is no ssh and no `kubectl`, and the cluster's
only open port is its API server. A sandbox that can make HTTPS requests and nothing else (a cloud agent, whose
requests go through an HTTPS proxy) can drive the pods of any cluster it can reach.

- **What it is not for.** Declaring or changing an object. A pod's objects are the pod's stage, applied by the
  infrastructure engine; the transport reads and runs, it never creates.
- **A pod's state is read from the API, not declared**: its StatefulSets and Pods, one line per workload
  (`net ready`, `lab waiting (lab: ImagePullBackOff)`). A pod whose namespace is not there yet is "nothing ready",
  not an error. The wait polls that read until every workload has its replica ready, and at the timeout says what
  is still waiting.
- **A shell is an exec.** `container shell` on a host that is a cluster runs `runuser -l <user>` in the member's
  container, in the clone, with a terminal when this process has one (the keys are raw for its length and a resize
  reaches the container). A command after `--` replaces the login shell. The container is addressed by namespace
  `<host>-<pod>`, Pod `net-0` (a member that shares the pod's network) or `<service>-0` (an isolated member), and
  container `<service>`; every error names the three.
- **Logs are masked.** A secret the engine holds is replaced line by line before it reaches your terminal. A
  followed log ends when you stop it (not an error) and fails with the pod named when the connection breaks;
  a tail of 0 shows nothing.
- **Through a proxy.** A sandbox that reaches the network only through an HTTPS proxy sets `HTTPS_PROXY` (and
  `NO_PROXY`, which names the servers that are reached directly): the API calls, the exec and attach sockets and the
  logs go through it, as through a `proxy-url` in the kubeconfig, which wins when it is there. Loopback is not exempt unless `NO_PROXY` names it.
- **Input to a command.** A terminal works on every cluster. Input that ends (`exec` with a string, a shell
  with piped input) needs the `v5.channel.k8s.io` exec protocol, which the API server offers from Kubernetes
  1.30; on an older cluster the call fails, naming the pod and the protocol, instead of returning without the
  command's output.
- **Sign-in programs.** The kubeconfig is checked as for the stage (above), and the client is told the same policy:
  no program runs unless `transport.kube.allowExecPlugins` is `true`.

Not built yet: the verbs that provision and sync a pod on a cluster, so `container shell` on a cluster host, which
needs a loaded pod, is refused with the rest until they are.

## The gateway

A host that declares `gateway` runs the gateway (sign-in, the pods' agent tokens, the broker) as a workload of the
front door's namespace, `<host>-system`, in the front door's stage. The engine builds one runtime-free description
of it (the image, the user, the data path, the ports, the values and the credential files) that the Compose
runtime reads too, so the two cannot drift:

| On Compose                                 | On the cluster                                                                                           |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| The `gateway` container                    | A StatefulSet of one replica, `gateway`                                                                  |
| Its data volume at `/data`                 | The claim `gateway-data` (`ReadWriteOnce`, 10 GiB unless the host says otherwise)                        |
| Its plain values (`--env`)                 | The ConfigMap `gateway-env`                                                                              |
| Its credentials, files of mode 0400        | The Secret `gateway-secrets`, mounted at `/run/secrets` (mode 0440, group of the container), `NAME_FILE` |
| Its published ports                        | The Service `gateway`, and the routes `gateway` (and `gateway-app` when it serves the app)               |
| `cap_drop: ALL`, no new privileges, limits | The same, in the container's security context and limits; no service account token is mounted            |

The credential values reach the cluster as secret inputs of the stage: no value is in a Pod spec, a ConfigMap or a
preview. The workload carries a hash of its image, values and credentials, so a change rolls it.

- A pod's routes that need sign-in point at the gateway's Service
  (`http://gateway.<host>-system.svc:8787/auth/verify`). For each pod the front door's namespace holds a
  `ReferenceGrant` that lets that pod's routes name that one Service, and nothing else.
- A pod's broker calls the gateway at that Service's address, not at its public name.
- A policy lets the front door's controller reach the gateway's ports, and the host's pods reach the API port.
- Each pod's namespace has a policy `to-gateway`: every Pod of it may open TCP to the gateway's port on the
  gateway's Pods, and to nothing else through it. The `way-out` policy leaves out the cluster's own ranges, so
  without this the broker's call to the gateway Service would be dropped wherever those ranges are set.
- **`host down` keeps the data.** The claim and the namespace stay on the cluster, as a pod's volumes stay. The
  stack declares both through a provider that adopts an object already there (`upsertExistingObjects`), so a
  spec that still declares the gateway meets its data again at the next `host up` instead of failing on
  `already exists`. A mocked test checks that provider; a live `host down` then `host up` on a cluster is not
  proved.
- `gateway.remote` (a host that runs no gateway) and `gateway.cluster` (the gateway's own nodes) are refused on
  a cluster, each with its reason.

### Backup and restore

The data of the gateway is declared by the runtime (`gatewayData`): a volume on Compose, and on a cluster a claim
that is saved either as a `VolumeSnapshot` (`snapshot.storage.k8s.io/v1`, when the cluster has a snapshot class)
or as a tarball streamed through the Pod (`tar -C /data -cf - .`). A tarball of a SQLite file that is being
written can be inconsistent: stop the gateway first (scale it to zero) or use the gateway's own backup. The
objects pass kubeconform; the verbs that run them need the cluster transport and are not built.

## A cluster you already have

The `kubernetes` profile (`hq init host --profile kubernetes --id <id> --context <name> --zone <zone>`, [the host
spec's keys](hosts.md#a-cluster-you-already-have)) is the same runtime on a cluster that is already there: EKS, GKE,
AKS, k3s on a server. The engine creates **nothing outside the cluster**: no machine, no node pool and no cluster. It
reaches the API with the kubeconfig above, and every object it makes is one of the stages' objects, in a namespace
whose name starts with the host's id.

**What the stage holds.** The host's stage, `<id>-front-door`, holds these objects, each by its own name. The
preview of the stage under a mocked program is golden (`front-door.cluster.preview.txt`: one `create` line for each of
the 15 resource definitions of the two pinned files, the namespace and every object below, and a test holds the list
to the objects the program declares), and the rendering passes kubeconform strictly. **`plan host` is not wired to a
cluster yet** (every verb refuses the unbuilt runtime), so this is the stage's preview, produced by `planFrontDoor`
against the provider, and not yet a command you can run:

| Object                                                                                   | When                                                                                   |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `Namespace <id>-system`                                                                  | always                                                                                 |
| The Gateway API's and the proxy's resource definitions                                   | always, adopted when the cluster has them, never deleted                               |
| `ServiceAccount`, `ClusterRole` and `ClusterRoleBinding` `traefik`, `Deployment traefik` | always                                                                                 |
| `Service traefik`                                                                        | always; a `LoadBalancer` with `ingress.cluster.loadBalancer`, with port 443 when `tls` |
| `GatewayClass <id>-system`, `Gateway hq`                                                 | always; the Gateway has an HTTPS listener on 8443 when `tls`                           |
| `Certificate <secretName>`, `cert-manager.io/v1`                                         | `ingress.cluster.tls.certManager`                                                      |
| The gateway's claim, ConfigMap, Secret, Service, policy, StatefulSet and routes          | the host has a `gateway:` block ([above](#the-gateway))                                |
| One namespace per pod, `<id>-<pod>`, with its objects                                    | a pod's own stage, per provision ([what a pod becomes](#what-a-pod-becomes))           |

**How it is reached.** With `loadBalancer` the front door's Service is a `LoadBalancer` on 80 (and 443 with `tls`):
the cloud gives it an address, and one wildcard record per zone at that address makes every name of the host
resolve. The engine does not read that address back from the Service yet, so `dns.provider` is `manual` here (the
schema refuses another): the record is yours to make. Without it the Service is inside the cluster and the way in is yours (your own load balancer, a tunnel, a
node's address). The proxy listens on 8000 for HTTP and, with `tls`, on 8443 for HTTPS; the Service's 443 goes to it.

**TLS.** With `tls` the Gateway terminates TLS on its HTTPS listener with the Secret `secretName` of the host's
namespace, and the proxy answers every plain HTTP request with a redirect to HTTPS on 443 (the Service's port, as it is
outside the cluster), so the load balancer's address never serves a route or the gateway's sign-in in cleartext. If the spec names a cert-manager issuer the cluster already has, the stage declares one `Certificate` for
`*.<zone>` of each of `dns.zones`, kept in that Secret, and cert-manager does the rest (a wildcard name needs an issuer
that solves DNS-01). Otherwise the Secret is the Gateway's own: yours to make. The engine installs no cert-manager,
creates no issuer and never writes a certificate. Pod routes attach to both listeners; the host's own routes are
unchanged. The `Certificate` is a custom resource: a cluster without cert-manager's definitions refuses it at apply,
naming the kind.

**What is proved and what is not.** The profile's file, the schema's refusals, the machine seam's answer, the doctor's
kubeconfig line, the objects and the stack's preview are tested (unit lane and the network lane's kubeconform). Not
proved: any run against a real cluster. Every verb still refuses a host on `runtime: kubernetes` (see the state of
this release, above), so `init host --profile kubernetes`, `plan host` and `host up` do nothing yet. The profile
is **experimental** until a live `host up`, `container provision`, `container shell` and `host down` has run on one
managed cluster and its time is recorded.

## Limits

- A member's process limit (`pod.limits.pids`) has no per-container setting on a cluster; the node's own limit
  applies.
- A writable host folder (the pod's dynamic folder, its lock) is a scratch volume of the Pod: the cluster has no
  machine folder to share.
- The claims are `ReadWriteOnce`. A volume two Pods mount (an isolated member's and `net`'s) needs both Pods on
  one node, which a single-node cluster always is.
- A Pod waits only for containers of its own Pod. One that waits for another Pod (an isolated member for `net`,
  `net` for the proxy) starts when the cluster schedules it and is restarted until what it needs answers.
- Inner `Docker` needs `sysbox` and its RuntimeClass on the nodes; it has not been run on a cluster yet.
- `Traefik` reads Secrets in every namespace (`get`, `list`, `watch`): its Kubernetes providers start an informer on
  them before they serve anything and the read has no label filter, so a ClusterRole without it never becomes
  ready. The front door has no TLS listener and `Traefik`'s container is non-root, read-only and drops every
  capability, but a cluster shared with others should know the front door's service account can read their
  Secrets; a cluster of your own per team does not have that problem. Restricting the providers to the pods'
  namespaces (`--providers.*.namespaces`, with a Role in each) is a per-pod change of the front door that is not
  built.

## Checked

- The objects of the baseline pod and of a pod with the egress proxy and an isolated member are golden files,
  and they and the front door pass kubeconform strictly, for Kubernetes 1.31 with the Gateway API's and
  `Traefik`'s kinds (`pnpm run test:net`).
- The pod's stage runs under the provider's mocks; its list of resources is golden. The same mocks check that a
  stage's state survives a default teardown (the next provision and a purge start from it), that a changed secret
  changes its workload's template, and that a cluster that does not answer never empties the state.
- The gateway's objects are a golden file and pass kubeconform strictly; the stage runs under the provider's
  mocks, and its claim and namespace are the only resources kept on removal (beside the cluster's resource
  definitions). The image, run the way the StatefulSet runs it (user 10001, every capability dropped, the
  credentials as read-only files of mode 0440), answered its health check, sent a sign-in redirect for a pod's
  name, and read its broker secret from the file, on the container engine.
- The `kube` transport runs against a fake API server that speaks both exec protocols (`v5` and `v4`): a command's
  output and exit code, input that ends (and its refusal on `v4`), a terminal and its resize, attach, a log (tail,
  previous, followed then stopped, followed then cut), a wait, and a proxy that carries the API calls, the exec
  socket and the log. It has not run against a real cluster: what a real API server answers (the protocol it
  negotiates, a missing namespace, a log that keeps streaming) is the fake's own account of it until a live run
  on kind or another cluster is recorded.
- A live apply on a kind cluster has not run yet: in the container this release was built in, kind's node
  could not start a container (its runtime failed with `can't get final child's PID from pipe`), so the time of
  one pod stage's apply on kind, beside the 14 to 17 s of a machine provision, is still to be recorded.
