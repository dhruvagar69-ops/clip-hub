create extension if not exists pg_trgm;

create table meta (
  key   text primary key,
  value text not null
);

create table devices (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  platform   text not null default 'other',
  token_hash text not null unique,                -- sha-256 of the device token; the token itself is never stored
  mode       text not null default 'SYNC' check (mode in ('SYNC', 'SEND_ONLY', 'RECEIVE_ONLY', 'DISABLED')),
  created_at timestamptz not null default now(),
  last_seen  timestamptz not null default now(),
  revoked_at timestamptz
);

-- One number line for "something was copied": a new item and every re-copy both take the next value,
-- so a client that reconnects can ask for everything with seq greater than the last one it saw.
create sequence item_seq;

create table items (
  id                 uuid primary key default gen_random_uuid(),
  seq                bigint not null default nextval('item_seq'),
  hash               text not null unique,        -- sha-256 of content: same text is one item
  content            text not null,
  type               text not null default 'text' check (type in ('text', 'url')),
  size               integer not null,
  source_device_id   uuid references devices(id) on delete set null,
  source_device_name text not null,
  created_at         timestamptz not null default now(),
  last_used_at       timestamptz not null default now(),
  pinned             boolean not null default false
);

create index items_seq_idx on items (seq);
create index items_last_used_idx on items (last_used_at);
create index items_content_trgm_idx on items using gin (content gin_trgm_ops);
