-- Offline alerts: one row per machine, so the scheduled job remembers between runs whether a machine has been
-- offline and when the owner was last phoned (lib/rental/alerts.js). No personal data: no phone number is stored.
-- Safe to run more than once.
create table if not exists public.machine_alerts (
  station         text primary key check (station ~ '^[A-Z0-9_-]{1,16}$'),
  offline_checks  integer not null default 0,              -- offline checks in a row
  offline_since   timestamptz,                             -- first offline check of the current run, empty when online
  last_checked_at timestamptz,
  last_online_at  timestamptz,
  last_call_at    timestamptz not null default 'epoch',    -- never empty, so a call can be claimed with one comparison
  last_call_id    text,                                    -- Bland's call id, to look the call up
  last_error      text,
  updated_at      timestamptz not null default now()
);

-- Only the server (service role key) can read or change it, like the other tables.
alter table public.machine_alerts enable row level security;
revoke all on table public.machine_alerts from anon, authenticated;
