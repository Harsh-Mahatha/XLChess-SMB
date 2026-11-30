-- Module 1.22: official updates entered and attested by an administrator (for example an XLChess release).
-- They are the evidence for source D7. SMB never invents or edits one: an entry is append-only, and a mistake is
-- fixed by adding a new entry.

create table smb.operator_entries (
  id            uuid primary key default gen_random_uuid(),
  stream        text not null check (stream ~ '^[a-z][a-z0-9_]{1,40}$'),     -- 'xlchess_updates'
  title         text not null check (char_length(title) between 1 and 200),
  summary       text not null check (char_length(summary) between 1 and 1500),
  version       text check (char_length(version) between 1 and 40),
  url           text not null check (url ~ '^https://[^ ]+$'),                -- the official page for the update
  released_at   timestamptz not null,
  attested_by   text not null,                                                -- XLChess user id of the administrator
  attested_at   timestamptz not null default now(),
  created_at    timestamptz not null default now()
);
create index operator_entries_stream on smb.operator_entries (stream, released_at);
create trigger operator_entries_immutable before update or delete on smb.operator_entries
  for each row execute function smb.immutable_except();
