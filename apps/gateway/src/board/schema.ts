// The tables of one board, in the SQLite a Durable Object (or `node:sqlite`, in tests) holds.
// The message tables follow the shape the upstream package's own SQLite backend keeps (a
// message is one JSON document with the columns a read filters on beside it), so a read here
// asks the same questions of the same columns. What the upstream keeps as separate logs
// (grants, schemas, schedules, registrations, the inbox) are tables of their own here: this
// backend runs in one place, in one transaction at a time, so a log to fold is not needed
// to make a write atomic.
//
// Applied with `create ... if not exists`, once per object start. A table never changes
// shape: a later release adds tables, or columns with a default.

export const SCHEMA: readonly string[] = [
  // The board's one log. A message's id is the index of its `message.posted`.
  `create table if not exists board_events (
    idx integer primary key autoincrement,
    event_id text not null unique,
    type text not null,
    payload text not null,
    created_at integer not null
  )`,
  `create table if not exists board_messages (
    id integer primary key,
    event_id text not null unique,
    channel text not null,
    re integer,
    by_actor text not null,
    by_principal text not null,
    by_profile text,
    from_key text,
    no_sync integer not null,
    text_lower text not null,
    deleted integer not null,
    created_at integer not null,
    replies integer not null default 0,
    at integer,
    data text not null
  )`,
  "create index if not exists board_messages_channel on board_messages (channel, id)",
  "create index if not exists board_messages_re on board_messages (re, id)",
  "create index if not exists board_messages_by_actor on board_messages (by_actor, id)",
  "create index if not exists board_messages_by_principal on board_messages (by_principal, id)",
  "create index if not exists board_threads_at on board_messages (at) where re is null",
  "create index if not exists board_threads_channel on board_messages (channel, at) where re is null",
  // A message as it was after each event that changed it: a feed shows an event with its message as it was then.
  `create table if not exists board_versions (
    log_index integer primary key,
    message_id integer not null,
    data text not null
  )`,
  "create index if not exists board_versions_message on board_versions (message_id, log_index)",
  // Labels, mentions and files of a message, for the filters that look them up.
  `create table if not exists board_terms (
    message_id integer not null,
    term text not null,
    value text not null,
    primary key (message_id, term, value)
  )`,
  "create index if not exists board_terms_term on board_terms (term, value, message_id)",
  `create table if not exists board_channels (
    path text primary key,
    last_index integer not null,
    messages integer not null,
    threads integer not null
  )`,
  `create table if not exists board_actors (
    id text primary key,
    handle_lower text not null,
    data text not null
  )`,
  "create index if not exists board_actors_handle on board_actors (handle_lower)",
  `create table if not exists board_sync_threads (
    thread text primary key,
    data text not null
  )`,
  `create table if not exists board_external_threads (
    external text primary key,
    thread text not null
  )`,
  `create table if not exists board_copies (
    message_id integer not null,
    target text not null,
    data text not null,
    primary key (message_id, target)
  )`,
  `create table if not exists board_external_messages (
    key text primary key,
    message_id integer not null
  )`,
  // Grants: g1 to g3 are the starting ones, the rest count up from g4.
  `create table if not exists board_grants (
    id integer primary key,
    principals text not null,
    can text not null,
    by_actor text,
    at integer
  )`,
  // A schema version is registered once and never changes.
  `create table if not exists board_schemas (
    name text not null,
    version integer not null,
    description text,
    schema text not null,
    by_actor text not null,
    at integer not null,
    primary key (name, version)
  )`,
  // Files: what the board knows of one (who sent it), and its bytes in chunks under the value limit of the store.
  `create table if not exists board_files (
    id text primary key,
    name text not null,
    type text not null,
    size integer not null,
    uploaded_by text,
    chunks integer not null
  )`,
  `create table if not exists board_file_chunks (
    id text not null,
    seq integer not null,
    data blob not null,
    primary key (id, seq)
  )`,
  `create table if not exists board_schedules (
    id integer primary key autoincrement,
    data text not null,
    next integer,
    created_at integer not null
  )`,
  "create index if not exists board_schedules_next on board_schedules (next) where next is not null",
  `create table if not exists board_leases (
    task integer not null,
    epoch integer not null,
    at integer not null,
    primary key (task, epoch)
  )`,
  // A registrant's watchers and syncs: one row per principal. `since` is the log position it was made at.
  `create table if not exists board_registrations (
    owner text primary key,
    data text not null
  )`,
  // What a registrant's watchers matched, its sync's events and its sync's inbox, queued for it to pull:
  // one queue per (queue, thread), oldest first, each leased until it is acked.
  `create table if not exists board_matches (
    id text primary key,
    owner text not null,
    queue text not null,
    thread text not null,
    data text not null,
    lease text,
    lease_until integer,
    retry_at integer,
    attempts integer not null default 0
  )`,
  "create index if not exists board_matches_queue on board_matches (owner, queue, thread)",
  // Every platform event a registrant's sync pushed, kept after it is acked: what `inbox` reads back.
  `create table if not exists board_inbox (
    id integer primary key autoincrement,
    owner text not null,
    sync text not null,
    event_id text not null,
    channel text not null,
    data text not null,
    created_at integer not null,
    unique (owner, sync, event_id)
  )`,
  `create table if not exists board_meta (
    key text primary key,
    value text not null
  )`,
];
