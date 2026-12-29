# Moving a host

A host can start on the machine in front of you and later live on a
server. (An agent's cloud sandbox set up by a script is not a host: step 3 of [From one repository to your team](growing.md).) This page says how `hq host move` does that, what it leaves behind, and how to move by hand.

## `hq host move`

```sh
hq host move --from <first host id> --to <second host id> --dry-run
hq host move --from <first host id> --to <second host id> --yes
```

`host move` puts the gateway and every pod of one host on another host of the same fleet, in steps it keeps a
record of, so a run that stops anywhere (a network drop, a closed laptop, a refusal) is run again with the same
command and goes on from where it was. It never deletes anything on the first host: it stops the gateway and the
pods there while it copies them, and going back is starting them again.

A move is between two machines: the first host is this machine (`transport.provider: local`) or a server, the second
is a server (`transport.provider: ssh`). Two hosts that are both this machine are one container daemon, with one gateway
and one set of container names, so `host move` refuses that pair before it reads anything.

1. **Planned.** It reads both host specs, the fleet and the first host, and lists what is in the way before anything
   changes: a pod that is not a pod of a fleet file (a lone container), a pod whose project would be named otherwise
   on the second host, a second host with no `gateway:` block of its own, a volume that packs to more than 256 MiB, a
   pod image that lacks the tools the copy runs (GNU tar, find, sha256sum, sort), and the credentials only a person
   can give the second host (its cloud and ssh credentials,
   [Which secrets a host needs](hosts.md#which-secrets-a-host-needs); what the first host's store would give it is
   counted as given). When the second host is up it is read too, and a pod of the move already there, or a
   `localhost/` image the copy needs that it does not have, is listed. A second host that is not up yet is read
   right after it is brought up, before anything is stopped on the first. `--dry-run` stops here and stops nothing
   on either host; a real run also reads whether the second host's gateway holds data, which stops that gateway for
   a moment, so a dry run only says that the gateway is there.
2. **Target up.** The stored values the second host needs are copied from the first host's store to the second's, by
   the engine, without printing one: the gateway's broker secret, its connect key, its tools secret and the GitHub App's values, so the
   services people connected and the incoming hooks keep working; each person's own `NAME__LOGIN` values and the pods'
   secrets. A value the second host already holds is left as it is. The gateway's **identity key**
   (`gateway.identity`) is never copied: the second host signs with its own, and its peers pin its public key. Then
   the second host is brought up (`host up`), with its gateway running and empty. Last, before anything is stopped,
   the image that reads and writes each pod's volumes (the pod's own image, as the first host runs it) is put on the
   second host: pulled after the same registry login the provision uses, and checked for the tools the copy runs.
   One it cannot get (a private image without a pull token, a `localhost/` image the host does not have) refuses
   the move here, with the first host still running.
3. **Frozen.** The first host's gateway, its tools server and the pod containers are stopped (they get 60 seconds to shut a database
   down), and the record names exactly the ones this move stopped.
4. **Copied.** The gateway's data goes over as `hq gateway restore` does it, into a gateway that holds nothing. The
   connected accounts, connectors and automations of its tools server go with it when both specs give the gateway the
   same `gateway.host`; otherwise the plan says that they stay, and people connect their accounts again. A
   gateway on the second host that holds data this move did not put there is refused with nothing changed, and there
   is no `--replace`: clear it or choose another target. (Only data an earlier, cut-short run of this move left,
   which is the same as what it read or what it recorded right after its own restore, is replaced.) Each pod's volumes (`repo-data`,
   `postgres-data`, the redis and s3 stores, `workspace-data`, and the nested engine's `docker-data`) are streamed
   from one host to the other as one archive each, with the files' owners as numbers. The engine reads a digest of
   every path (type, mode, owner, link) and of every file's bytes on both ends, and a volume whose digest differs is
   refused. A volume is written only where no container of that pod exists and no volume of that name exists that
   this move did not make: it never writes over data. A retry makes again the volumes it made before.
5. **Cut over.** Each pod is provisioned on the second host from the same fleet file, on those volumes, so each
   pod opens with its clone, its branch and its database as they were (the clone's checkout is kept once, as a
   restore from a checkpoint keeps it).
6. **Verified.** Every pod container and the gateway run on the second host. The move then prints what a person
   does.

What it does not copy: a pod's **tailnet device** (two devices cannot hold one identity: the second host's pods join
the tailnet as new devices, and the first host's stay until you remove them), its **ssh keys** (a provision writes
them), the host's own **state** and every stored credential beyond the list above, and the files of the pod's folder
on the host (a provision writes them). `--without-docker-data` leaves the nested engine's images behind, which the pod
pulls again: they are by far the biggest volume.

What it prints for a person, with the exact values:

- the **DNS records**, when the second host's names are kept by hand (`dns.provider: manual`): the `*.<zone>` record
  with the second host's address;
- the **callback URL** to add to the GitHub App (only the App's owner can change it, in its settings), which is
  the second host's `https://app.<zone>/auth/callback/github`. `hq setup github-app --host <id> --check` prints
  the callback a host needs, too; GitHub does not report an App's callbacks, so it states it and cannot read it;
- the new **`hq login --server`** (the second host's gateway name), which everyone signs in at again, and the
  number of incoming hook URLs that carry the old name;
- when the first host's gateway answers on your tailnet (`ingress.provider: tailnet`), its device, which stays on the
  tailnet until you delete it in the admin console once the first host is gone. A server takes no tailnet ingress, so
  the origin changes in such a move and everyone signs in again at the new name: a tailnet name cannot be kept.

```sh
hq host move --from <first> --to <second> --unfreeze --yes   # going back: start the first host's containers again
```

`--unfreeze` starts exactly the containers the move stopped, and the copy that was made is made again from a fresh
stop the next time. Once the second host's pods exist, starting the first host's again means two hosts hold the same
people: take the second host's pods down first (`hq container teardown`). When you are sure, remove the first host
the way this page says below.

The record is `.orchestrator/move/<first>--<second>.json` in your HQ: names, counts and digests, never a value, and
ignored by git. Delete it to plan a move again; nothing on either host is undone by deleting it.

## Moving by hand

`host move` needs both hosts to be hosts of this engine. Moving without it is two host specs, and it is the same as
before: stand the second one up and leave the first.

1. Write the server's host spec beside the first one, with another id: `hq init host --profile ssh`,
   `aws` or `hetzner` ([Host specs](hosts.md), [the quickstart](quickstart.md#pick-the-shape-of-your-host)). Its
   images come from your HQ's `Images` workflow and a registry, not from `hq host images`.
2. Bring it up the way its profile says, and give each person their pod on it with `hq container provision`.
3. When nothing is left on the first host, remove it:

```sh
hq container teardown --host <first host id> --user <login> --repo <file>
hq host down --host <first host id> --dry-run
hq host down --host <first host id> --yes
```

Nothing is copied by that route except the gateway's data and a container's [checkpoint](#pod-checkpoints), when you
copy them:

- **The containers' volumes** stay on the first host. `container teardown` keeps them there, and `host down` does not
  touch them. Push what you want to keep before you stop working in the container, or take a
  [checkpoint](#pod-checkpoints) of the container and start it from that on the second host.
- **The gateway's data**: `hq gateway backup --host <first>` and `hq gateway restore --host <second> --file <archive>`
  ([Backing up and restoring the gateway](known-limits.md#backing-up-and-restoring-the-gateway)). A second host with
  keys of its own cannot open the connected services and hooks in it: people connect their services again and the
  hooks are made again, with new URLs. `host move` copies the keys, so they work. The accounts, connectors and
  automations of a tools server come back only under the same name and the same `GATEWAY_TOOLS_SECRET`.
- **The state and the stored secrets** stay with the first host: a host on this machine keeps them in the config
  folder of the user who ran the verbs (`backend: file`). Every credential the second host needs is stored for it
  again ([Which secrets a host needs](hosts.md#which-secrets-a-host-needs)).
- **The names.** A host on this machine answers under `localhost`; a server answers under your zone. Links and
  bookmarks to the old names stop working.
- **The gateway's identity among other gateways** (`gateway.identity`), when it has peers: the second host signs
  with its own key, so each peer pins the second host's public key in its `gateway.peers`.

## Pod checkpoints

A checkpoint is one developer container, saved: a lone container, or one member of a pod. Take one, and start the
same container from it later, on the same host or on another:

```sh
hq container checkpoint --host <first host id> --user <login> --repo <file> [--entry <owner/name>]
hq container checkpoint list --host <second host id> --user <login>
hq container provision --host <second host id> --user <login> --repo <file> --from-checkpoint <id>
```

- **What it holds.** What the container changed in its image: it is committed (`docker commit`) and the paths
  `docker diff` names are packed from the commit, with their owners, beside the paths it removed. The image it was
  made from is named, not copied, so the second host must have it: it pulls it (a private image with the pull token
  the provision already uses, logged in before the pull), or you build it with `hq host images`. Then the clone
  (`repo-data`) and the database (`postgres-data`), whole. Not the tailnet device's state (two devices would share one
  identity), the ssh keys (a provision writes them) or the nested engine's images.
- **What the engine wrote for the container's boot is left out**: the broker credential file
  (`/run/factory/broker.env`, root's, the git capability and the gateway's Access token) and the env file in the clone
  (`env.file`, the resolved `env.secrets`). The boot writes both again, so a restored container has them fresh and the
  state home never holds them.
- **The container stops while it is copied**, so the database's files are consistent, and starts again as soon as
  the copy is made, whatever happens.
- **Where it is kept.** In the host's state home, beside the infrastructure's own state, under
  `hq-checkpoints/<login>/`: a bucket of your own cloud account, or the state folder on the machine. A host whose
  state is in the same place (the same account, or the same machine) finds it; a state in AWS keeps none yet. The
  format is the gateway backup's: one gzip tar with its SHA-256 and length, at most 256 MiB. It holds the clone and
  the database, and whatever the person wrote into their home or their repository, secrets they put there
  themselves included: keep the state home as private as the state.
- **Explicit only.** Nothing takes a checkpoint on its own. One person keeps at most 5; a sixth is refused until one is
  removed with `hq container checkpoint delete --host <id> --user <login> --id <id>`.
- **A restore never writes over data.** `--from-checkpoint` is refused, with nothing changed, on a host where that
  container or its clone or database volume already exists (purge it there first), and for a checkpoint of another
  person or of a repository the provision does not run. The container runs `localhost/hq-checkpoint/<id>:1`, the
  image the restore made, and it keeps it: a later provision (of the container, of another member of its pod, or the
  unattended sync) reads the image the container runs and does not recreate it from the repository's image, nor report
  it stale. `hq container teardown` (or `purge`) removes the container and with it the pin; the next provision then runs the
  repository's image, on the volumes that stay (`purge` removes those too).
- **A failed provision is retried with the same command.** If the provision fails after the restore and before the
  container exists, the restore's image and volumes are removed again. If the container was created, they stay (they
  are the container's), and the same `--from-checkpoint` finds them (they carry the checkpoint's label), makes nothing
  and goes on.
- **A restored container is not checkpointed.** Its image changes are taken against the restored image, so the archive
  would miss what the first checkpoint held and a host without that image could not rebuild it; the verb refuses, with
  nothing stopped. Take the checkpoint of a container that runs its repository's image, and keep that one.

## Not built yet

A verb that copies a host's whole state to another place is not part of the engine: `host move` copies the
stored values the second host needs, not the state. [Known limits](known-limits.md#a-host-on-this-machine) lists what else a
host on this machine does not do.
