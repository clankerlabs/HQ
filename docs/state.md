# A host's state

A host's state is what the engine remembers about it between runs: the record of the resources
it created, and the host's secrets, encrypted, stored beside that record. The host spec's
`state` block says where it lives ([Host specs](hosts.md#state)). This page is about the places
it can live, and about carrying it from one place to another when the machine it ran on goes away.

## Where it lives

| `state.backend` | Where                                                                                               | Outlives                      |
| --------------- | --------------------------------------------------------------------------------------------------- | ----------------------------- |
| `r2`            | a bucket in your edge account (`accountId`), opened with `REPLICATOR_STATE_TOKEN`                   | every machine                 |
| `s3`            | a bucket in your cloud account (`region`, `bucket`), opened with your cloud credentials or a role   | every machine                 |
| `file`          | `$XDG_DATA_HOME/hq/state` (else in the `share` folder of `~/.local`) of the user who runs the verbs | the user's account on it      |
| `ephemeral`     | `$XDG_RUNTIME_DIR/hq/state`, else `hq-<uid>/state` in the system's temporary folder                 | nothing: it ends with the run |

The first write makes the bucket when it is not there. An `s3` bucket's name is yours to choose, because S3 takes each
name once in the world; an `r2` bucket is always `hq-state`, one per account.

The two folder backends need no account and no token, so `hq secrets set` and `hq secrets list`
work offline. Each folder is the user's own: it is created with mode `700`, and a folder another
user owns, one others may write to, or a symbolic link in its place is refused. The secrets in it
are encrypted.

A relative `XDG_DATA_HOME` or `XDG_RUNTIME_DIR` is ignored, as the XDG base directory
specification says. The paths are the same on Linux and macOS.

`ephemeral` is for a machine that is thrown away: a sandbox, a CI job. `hq init host --profile
docker` writes it when the `CI` variable is set, and `file` otherwise; `--state file` or
`--state ephemeral` chooses. A workflow on a hosted runner refuses `file` (it would vanish with
the runner while looking permanent) and accepts `ephemeral`, which says so.

## Carrying it: export and import

A state in a folder lives on one machine. To use the host from another machine, carry it there
as one file only the receiver can open:

```bash
# On the new machine: a key of its own. The identity stays here; the recipient is printed.
hq state key --out ~/.config/hq/state.key

# On the old machine: the state and the secrets, sealed to that recipient.
hq state export --host <id> --recipient age1… --out <id>.state.age

# Back on the new machine, with the same host spec:
hq state import --host <id> --in <id>.state.age --identity ~/.config/hq/state.key
hq host diagnostics --host <id>
```

The file is sealed with [age](https://age-encryption.org/v1) to X25519 recipients: without one
of their identities, nobody reads a byte of it, the names of the secrets included. Any age tool
opens it (`age -d -i <identity>`), and `--recipient` takes keys made with `age-keygen` as well,
several separated by commas. The key file is written with mode `600` and never over another
file. In a workflow, `--identity-env <NAME>` reads the identity from a variable the platform's
secrets set, so it never touches the disk.

What the file holds: the host's record, its secret store and the key that encrypts it, the
app-wide values every host of the app falls back to, and the outputs the engine published. Not
the history of earlier runs and never a lock: a state a run holds (or a run killed while it held
it) is refused until the lock is gone. Every object carries its digest, checked on import.

Import writes into the backend the host spec names on the importing machine, all or nothing: an
object that is already there with other bytes refuses the whole import before anything is
written, so an import never overwrites another host's state. Once written, it lists the secret
names from there and refuses when one is missing. The names are printed,
never a value. The file still opens with the identity afterwards, so remove it once the host runs.

## Moving it: `state move`

`state move` is the two in one step, from the backend the spec names to another, without a file:

```bash
hq state move --host <id> --to r2 --account <32 hex digits>
hq state move --host <id> --to s3 --region <region> --state-bucket <name>
hq state move --host <id> --to file
```

It checks the rewritten `state` block first and refuses one the spec would not accept, before
copying anything. Then it copies, reads every secret name back from the new backend and compares
them with the old one; only when they match does it rewrite the `state` block of the host spec.
The old copy is left in place: remove it yourself once the host runs from the new one.

## The program that applies it

The engine applies a host with an infrastructure program it fetches itself, at one exact version, checked against the
digest the engine holds. That program and the provider plugins it uses are kept once per machine in
`$XDG_CACHE_HOME/hq/infra` (else `~/.cache/hq/infra`), outside any set-up of your own. The folder is only a cache:
delete it and the next run fetches it again. `hq egress hosts` lists the names it is fetched from.

## Through a proxy

The engine's own requests (the state bucket, a cloud's API) follow the standard variables:
`HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY`, and a certificate authority file named by
`SSL_CERT_FILE`. When one of them is set, the engine starts itself once more with what makes
Node read them (`NODE_USE_ENV_PROXY=1`, `NODE_EXTRA_CA_CERTS`); set either of those yourself and
it does not. The tools the engine runs read the same variables
themselves.
