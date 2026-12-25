create table waitlist (
  email      text primary key,
  site       text,
  created_at text not null default (datetime('now'))
);
create table daily (
  day   text primary key,
  scans integer not null
);
