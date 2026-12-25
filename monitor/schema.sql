create table waitlist (
  email      text primary key,
  site       text,
  source     text not null default 'direct',
  created_at text not null default (datetime('now'))
);
create table scans (
  day    text not null,
  source text not null,
  count  integer not null,
  primary key (day, source)
);
