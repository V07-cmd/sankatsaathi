-- SankatSaathi: Supabase (Postgres + PostGIS) Schema & Row Level Security
-- Teammate B: data, login, roles, state machine audit log, private photos, email outbox

create extension if not exists postgis;
create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1. Profiles (roles strictly controlled server-side; users cannot self-promote)
-- ---------------------------------------------------------------------------
create table if not exists profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text,
  name text,
  role text not null default 'citizen'
    check (role in ('citizen', 'officer', 'admin')),
  created_at timestamptz not null default now()
);

-- Automatically create a 'citizen' profile on signup
create or replace function handle_new_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, name, role)
  values (
    new.id,
    new.email,
    coalesce(new.raw_user_meta_data->>'name', split_part(coalesce(new.email, ''), '@', 1)),
    'citizen'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_auth_user();

-- Prevent authenticated users from changing their own role via PostgREST
create or replace function prevent_self_role_change()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.role is distinct from old.role then
    if current_user not in ('postgres', 'supabase_admin')
       and coalesce(auth.role(), '') <> 'service_role'
       and coalesce(current_user_role(), '') <> 'admin' then
      raise exception 'Only an admin/service_role can change user roles.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_prevent_self_role_change on profiles;
create trigger trg_prevent_self_role_change
  before update on profiles
  for each row execute function prevent_self_role_change();

-- Helper role check for RLS policies
create or replace function current_user_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from public.profiles where id = auth.uid();
$$;

revoke execute on function handle_new_auth_user() from public, anon;
revoke execute on function current_user_role() from public, anon;

-- ---------------------------------------------------------------------------
-- 2. Cases (exact status enum from team contract)
-- ---------------------------------------------------------------------------
create table if not exists cases (
  id uuid primary key default gen_random_uuid(),
  ticket_code text unique,
  owner_id uuid references profiles(id) on delete set null,
  title text not null default 'Civic Issue',
  category text not null,
  department text not null,
  department_name text,
  urgency text not null default 'medium'
    check (urgency in ('low', 'medium', 'high')),
  status text not null default 'drafted'
    check (status in (
      'drafted', 'filed', 'acknowledged', 'claimed_fixed',
      'verified_fixed', 'escalated', 'reopened'
    )),
  is_hazard boolean not null default false,
  is_simulated boolean not null default true,
  location geography(point, 4326),
  location_label text not null default '',
  area_key text not null default '',
  sla_hours integer not null default 72 check (sla_hours > 0),
  due_at timestamptz,
  auto_escalated_at timestamptz,
  escalation_target text,
  english_letter text,
  regional_summary text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Enforce immutable SLA/simulation fields & valid status transitions on direct SQL/PostgREST updates
create or replace function guard_case_updates()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  actor_role text := coalesce(current_user_role(), '');
  is_trusted boolean := current_user in ('postgres', 'supabase_admin') or coalesce(auth.role(), '') = 'service_role';
begin
  new.updated_at := now();
  if is_trusted then
    return new;
  end if;
  if new.owner_id is distinct from old.owner_id
     or new.ticket_code is distinct from old.ticket_code
     or new.is_simulated is distinct from old.is_simulated
     or new.sla_hours is distinct from old.sla_hours
     or new.due_at is distinct from old.due_at
     or new.auto_escalated_at is distinct from old.auto_escalated_at then
    raise exception 'Cannot modify protected case fields directly.';
  end if;
  if new.status is distinct from old.status then
    if actor_role not in ('officer', 'admin') and not (
      old.owner_id = auth.uid() and (
        (old.status = 'drafted' and new.status = 'filed') or
        (old.status = 'claimed_fixed' and new.status in ('verified_fixed', 'reopened')) or
        (old.status = 'verified_fixed' and new.status = 'reopened')
      )
    ) then
      raise exception 'Forbidden status transition % -> %', old.status, new.status;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_case_updates on cases;
create trigger trg_guard_case_updates
  before update on cases
  for each row execute function guard_case_updates();

create index if not exists idx_cases_location on cases using gist (location);
create index if not exists idx_cases_status_due on cases (status, due_at);
create index if not exists idx_cases_owner on cases (owner_id);
create index if not exists idx_cases_hazard on cases (is_hazard, status);
create index if not exists idx_cases_area_key on cases (area_key);

-- ---------------------------------------------------------------------------
-- 3. Reports
-- ---------------------------------------------------------------------------
create table if not exists reports (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references cases(id) on delete cascade,
  user_id uuid references profiles(id) on delete set null,
  description text not null check (char_length(description) between 5 and 4000),
  language_code text not null default 'en-IN',
  photo_id uuid,
  photo_path text,
  photo_hash text,
  is_reused_photo boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_reports_case on reports (case_id);
create index if not exists idx_reports_case_user on reports (case_id, user_id);
create index if not exists idx_reports_user on reports (user_id);
create index if not exists idx_reports_photo_hash on reports (photo_hash);

-- ---------------------------------------------------------------------------
-- 4. Department replies (simulated or real; officer/admin only)
-- ---------------------------------------------------------------------------
create table if not exists department_replies (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references cases(id) on delete cascade,
  actor_id uuid references profiles(id) on delete set null,
  actor_role text,
  reply_label text not null
    check (reply_label in ('acknowledged', 'transferred', 'needs_info', 'claimed_fixed')),
  message text not null,
  is_simulated boolean not null default true,
  approved_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_replies_case on department_replies (case_id);
create index if not exists idx_replies_actor on department_replies (actor_id);

-- ---------------------------------------------------------------------------
-- 5. Evidence photos (private storage, metadata stripped, hashed)
-- ---------------------------------------------------------------------------
create table if not exists evidence_photos (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references cases(id) on delete cascade,
  uploaded_by uuid references profiles(id) on delete set null,
  storage_path text not null,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 15728640),
  sha256_hash text not null,
  kind text not null default 'follow_up'
    check (kind in ('initial', 'follow_up', 'closure_claim')),
  is_reused boolean not null default false,
  metadata_stripped boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_evidence_case on evidence_photos (case_id);
create index if not exists idx_evidence_hash on evidence_photos (sha256_hash);
create index if not exists idx_evidence_uploader on evidence_photos (uploaded_by);

-- ---------------------------------------------------------------------------
-- 6. Case events (immutable state-machine audit log)
-- ---------------------------------------------------------------------------
create table if not exists case_events (
  id bigint generated always as identity primary key,
  case_id uuid not null references cases(id) on delete cascade,
  actor_id uuid references profiles(id) on delete set null,
  event_type text not null,
  from_status text,
  to_status text,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists idx_case_events_case on case_events (case_id, created_at);
create index if not exists idx_case_events_actor on case_events (actor_id);

create or replace function prevent_case_event_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'case_events is append-only.';
end;
$$;

drop trigger if exists trg_case_events_immutable on case_events;
create trigger trg_case_events_immutable
  before update or delete on case_events
  for each row execute function prevent_case_event_mutation();

-- ---------------------------------------------------------------------------
-- 7. Test-mode email outbox (never send to unverified recipients)
-- ---------------------------------------------------------------------------
create table if not exists email_outbox (
  id uuid primary key default gen_random_uuid(),
  case_id uuid references cases(id) on delete set null,
  recipient text not null,
  subject text not null,
  body text not null,
  status text not null check (status in ('queued_test', 'sent_test', 'blocked_unverified_recipient')),
  created_at timestamptz not null default now()
);
create index if not exists idx_outbox_case on email_outbox (case_id);

-- ---------------------------------------------------------------------------
-- Row Level Security (default deny; strict per-user & role policies)
-- ---------------------------------------------------------------------------
alter table profiles enable row level security;
alter table cases enable row level security;
alter table reports enable row level security;
alter table department_replies enable row level security;
alter table evidence_photos enable row level security;
alter table case_events enable row level security;
alter table email_outbox enable row level security;

-- Column-level restriction: authenticated users can only update their own name on profiles
revoke update on public.profiles from authenticated;
grant update (name) on public.profiles to authenticated;

-- profiles
drop policy if exists "profiles_select_own_or_admin" on profiles;
create policy "profiles_select_own_or_admin" on profiles
  for select using (id = auth.uid() or current_user_role() = 'admin');
drop policy if exists "profiles_update_own_name" on profiles;
create policy "profiles_update_own_name" on profiles
  for update using (id = auth.uid()) with check (id = auth.uid());

-- cases: citizens see only their own cases (or cases they reported); officers/admins see all
drop policy if exists "cases_select_owner_or_staff" on cases;
create policy "cases_select_owner_or_staff" on cases
  for select using (
    owner_id = auth.uid()
    or exists (select 1 from reports r where r.case_id = cases.id and r.user_id = auth.uid())
    or current_user_role() in ('officer', 'admin')
  );
drop policy if exists "cases_insert_authenticated" on cases;
create policy "cases_insert_authenticated" on cases
  for insert with check (
    auth.uid() is not null
    and owner_id = auth.uid()
    and status = 'drafted'
    and is_simulated = true
    and auto_escalated_at is null
  );
drop policy if exists "cases_update_staff_or_owner_limited" on cases;
create policy "cases_update_staff_or_owner_limited" on cases
  for update
  using (owner_id = auth.uid() or current_user_role() in ('officer', 'admin'))
  with check (owner_id = auth.uid() or current_user_role() in ('officer', 'admin'));

-- reports: citizens see only their own; can only insert onto cases they own (or staff)
drop policy if exists "reports_select_own_or_staff" on reports;
create policy "reports_select_own_or_staff" on reports
  for select using (user_id = auth.uid() or current_user_role() in ('officer', 'admin'));
drop policy if exists "reports_insert_own" on reports;
create policy "reports_insert_own" on reports
  for insert with check (
    user_id = auth.uid()
    and (
      current_user_role() in ('officer', 'admin')
      or exists (select 1 from public.cases c where c.id = reports.case_id and c.owner_id = auth.uid())
    )
  );

-- department_replies: visible to case owner/reporter or staff; insert only by officer/admin (qualified outer column!)
drop policy if exists "replies_select_case_party" on department_replies;
create policy "replies_select_case_party" on department_replies
  for select using (
    current_user_role() in ('officer', 'admin')
    or exists (select 1 from public.cases c where c.id = department_replies.case_id and c.owner_id = auth.uid())
    or exists (select 1 from public.reports r where r.case_id = department_replies.case_id and r.user_id = auth.uid())
  );
drop policy if exists "replies_insert_staff" on department_replies;
create policy "replies_insert_staff" on department_replies
  for insert with check (
    current_user_role() in ('officer', 'admin')
    and actor_id = auth.uid()
    and (approved_by is null or approved_by = auth.uid())
  );

-- evidence_photos: visible to case owner/reporter or staff (qualified outer column!)
drop policy if exists "evidence_select_case_party" on evidence_photos;
create policy "evidence_select_case_party" on evidence_photos
  for select using (
    uploaded_by = auth.uid()
    or current_user_role() in ('officer', 'admin')
    or exists (select 1 from public.cases c where c.id = evidence_photos.case_id and c.owner_id = auth.uid())
    or exists (select 1 from public.reports r where r.case_id = evidence_photos.case_id and r.user_id = auth.uid())
  );
drop policy if exists "evidence_insert_party" on evidence_photos;
create policy "evidence_insert_party" on evidence_photos
  for insert with check (
    uploaded_by = auth.uid()
    and (
      current_user_role() in ('officer', 'admin')
      or exists (select 1 from public.cases c where c.id = evidence_photos.case_id and c.owner_id = auth.uid())
      or exists (select 1 from public.reports r where r.case_id = evidence_photos.case_id and r.user_id = auth.uid())
    )
  );

-- case_events: visible to case owner/reporter or staff; immutable (qualified outer column!)
drop policy if exists "events_select_case_party" on case_events;
create policy "events_select_case_party" on case_events
  for select using (
    current_user_role() in ('officer', 'admin')
    or exists (select 1 from public.cases c where c.id = case_events.case_id and c.owner_id = auth.uid())
    or exists (select 1 from public.reports r where r.case_id = case_events.case_id and r.user_id = auth.uid())
  );

-- email_outbox: admin only
drop policy if exists "outbox_admin_only" on email_outbox;
create policy "outbox_admin_only" on email_outbox
  for select using (current_user_role() = 'admin');

-- Public-safe hazards view (no internal cases.id UUID, no owner PII, coarse rounded location only!)
drop view if exists public_hazards;
create view public_hazards as
select
  ticket_code,
  category,
  department,
  status,
  urgency,
  is_simulated,
  area_key,
  round(ST_Y(location::geometry)::numeric, 2) as approx_lat,
  round(ST_X(location::geometry)::numeric, 2) as approx_lng,
  created_at,
  due_at
from cases
where is_hazard = true
  and status not in ('drafted', 'verified_fixed');

revoke all on public.public_hazards from public, anon, authenticated;
grant select on public.public_hazards to anon, authenticated;

-- Private Storage bucket (run once in Supabase SQL Editor / Dashboard)
-- insert into storage.buckets (id, name, public)
-- values ('case-evidence', 'case-evidence', false)
-- on conflict (id) do nothing;
