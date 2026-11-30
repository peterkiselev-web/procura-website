-- Staff codes kept in the database, so a code can be added or switched off at once, with no deploy.
-- Only a fingerprint of each code is stored (sha256 of the code in capitals, without spaces or dashes), never the
-- code itself. Codes in STAFF_CODES (Netlify) keep working alongside these. Safe to run more than once.
create table if not exists public.staff_codes (
  code_hash   text primary key check (code_hash ~ '^[0-9a-f]{64}$'),
  name        text not null check (name ~ '^[A-Za-z0-9 ._''-]{1,30}$'),  -- who the code belongs to, shown on /admin
  active      boolean not null default true,                            -- untick to stop a code (within a minute)
  created_at  timestamptz not null default now()
);

-- Only the server (service role key) can read it, like the rentals table.
alter table public.staff_codes enable row level security;
revoke all on table public.staff_codes from anon, authenticated;
