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
as $$
begin
  if new.role is distinct from old.role and coalesce(current_setting('request.jwt.claim.role', true), '') <> 'service_role' then
    raise exception 'Only an admin/service_role can change user roles.';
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
  select role from public.profiles where id = (select auth.uid());
$$;
revoke execute on function public.current_user_role() from public, anon;
grant execute on function public.current_user_role() to authenticated;
revoke execute on function public.handle_new_auth_user() from public, anon, authenticated;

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
  sla_hours integer not null default 72,
  due_at timestamptz,
  auto_escalated_at timestamptz,
  escalation_target text,
  english_letter text,
  regional_summary text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_cases_location on cases using gist (location);
create index if not exists idx_cases_status_due on cases (status, due_at);
create index if not exists idx_cases_owner on cases (owner_id);
create index if not exists idx_cases_hazard on cases (is_hazard, status);

-- ---------------------------------------------------------------------------
-- 3. Reports
-- ---------------------------------------------------------------------------
create table if not exists reports (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references cases(id) on delete cascade,
  user_id uuid not null references profiles(id) on delete cascade,
  description text not null,
  language_code text not null default 'en-IN',
  photo_path text,
  photo_hash text,
  is_reused_photo boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists idx_reports_case on reports (case_id);
create index if not exists idx_reports_user on reports (user_id);
create index if not exists idx_reports_photo_hash on reports (photo_hash);

-- ---------------------------------------------------------------------------
-- 4. Department replies (simulated or real; officer/admin only)
-- ---------------------------------------------------------------------------
create table if not exists department_replies (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references cases(id) on delete cascade,
  actor_id uuid references profiles(id) on delete set null,
  reply_label text not null
    check (reply_label in ('acknowledged', 'transferred', 'needs_info', 'claimed_fixed')),
  message text not null,
  is_simulated boolean not null default true,
  approved_by uuid references profiles(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_replies_case on department_replies (case_id);

-- ---------------------------------------------------------------------------
-- 5. Evidence photos (private storage, metadata stripped, hashed)
-- ---------------------------------------------------------------------------
create table if not exists evidence_photos (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references cases(id) on delete cascade,
  uploaded_by uuid not null references profiles(id) on delete cascade,
  storage_path text not null,
  mime_type text not null check (mime_type in ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes integer not null check (size_bytes > 0 and size_bytes <= 5242880),
  sha256_hash text not null,
  kind text not null default 'follow_up'
    check (kind in ('initial', 'follow_up', 'closure_claim')),
  is_reused boolean not null default false,
  metadata_stripped boolean not null default true,
  created_at timestamptz not null default now()
);

create index if not exists idx_evidence_case on evidence_photos (case_id);
create index if not exists idx_evidence_hash on evidence_photos (sha256_hash);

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

-- profiles
drop policy if exists "profiles_select_own_or_admin" on profiles;
create policy "profiles_select_own_or_admin" on profiles
  for select to authenticated
  using (id = (select auth.uid()) or current_user_role() = 'admin');
drop policy if exists "profiles_update_own_name" on profiles;
create policy "profiles_update_own_name" on profiles
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

-- cases: citizens see only their own cases (or cases they reported); officers/admins see all
drop policy if exists "cases_select_owner_or_staff" on cases;
create policy "cases_select_owner_or_staff" on cases
  for select to authenticated
  using (
    owner_id = (select auth.uid())
    or exists (select 1 from reports r where r.case_id = cases.id and r.user_id = (select auth.uid()))
    or current_user_role() in ('officer', 'admin')
  );
drop policy if exists "cases_insert_authenticated" on cases;
create policy "cases_insert_authenticated" on cases
  for insert to authenticated
  with check ((select auth.uid()) is not null and owner_id = (select auth.uid()));
drop policy if exists "cases_update_staff_or_owner_limited" on cases;
create policy "cases_update_staff_or_owner_limited" on cases
  for update to authenticated
  using (owner_id = (select auth.uid()) or current_user_role() in ('officer', 'admin'))
  with check (owner_id = (select auth.uid()) or current_user_role() in ('officer', 'admin'));

-- reports: citizens see only their own; staff see all
drop policy if exists "reports_select_own_or_staff" on reports;
create policy "reports_select_own_or_staff" on reports
  for select to authenticated
  using (user_id = (select auth.uid()) or current_user_role() in ('officer', 'admin'));
drop policy if exists "reports_insert_own" on reports;
create policy "reports_insert_own" on reports
  for insert to authenticated
  with check (user_id = (select auth.uid()));

-- department_replies: visible to case owner/reporter or staff; insert only by officer/admin
drop policy if exists "replies_select_case_party" on department_replies;
create policy "replies_select_case_party" on department_replies
  for select to authenticated
  using (
    current_user_role() in ('officer', 'admin')
    or exists (select 1 from cases c where c.id = case_id and c.owner_id = (select auth.uid()))
    or exists (select 1 from reports r where r.case_id = case_id and r.user_id = (select auth.uid()))
  );
drop policy if exists "replies_insert_staff" on department_replies;
create policy "replies_insert_staff" on department_replies
  for insert to authenticated
  with check (current_user_role() in ('officer', 'admin'));

-- evidence_photos: visible to case owner/reporter or staff
drop policy if exists "evidence_select_case_party" on evidence_photos;
create policy "evidence_select_case_party" on evidence_photos
  for select to authenticated
  using (
    uploaded_by = (select auth.uid())
    or current_user_role() in ('officer', 'admin')
    or exists (select 1 from cases c where c.id = case_id and c.owner_id = (select auth.uid()))
    or exists (select 1 from reports r where r.case_id = case_id and r.user_id = (select auth.uid()))
  );
drop policy if exists "evidence_insert_party" on evidence_photos;
create policy "evidence_insert_party" on evidence_photos
  for insert to authenticated
  with check (
    uploaded_by = (select auth.uid())
    and (
      current_user_role() in ('officer', 'admin')
      or exists (select 1 from cases c where c.id = case_id and c.owner_id = (select auth.uid()))
      or exists (select 1 from reports r where r.case_id = case_id and r.user_id = (select auth.uid()))
    )
  );

-- case_events: visible to case owner/reporter or staff; immutable (no update/delete policies)
drop policy if exists "events_select_case_party" on case_events;
create policy "events_select_case_party" on case_events
  for select to authenticated
  using (
    current_user_role() in ('officer', 'admin')
    or exists (select 1 from cases c where c.id = case_id and c.owner_id = (select auth.uid()))
    or exists (select 1 from reports r where r.case_id = case_id and r.user_id = (select auth.uid()))
  );

-- email_outbox: admin only
drop policy if exists "outbox_admin_only" on email_outbox;
create policy "outbox_admin_only" on email_outbox
  for select to authenticated
  using (current_user_role() = 'admin');

-- Public-safe hazards view (security_invoker = true so RLS is never bypassed!)
create or replace view public_hazards with (security_invoker = true) as
select
  id,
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
  and status <> 'verified_fixed';

-- Private Storage bucket (idempotent; public = false)
insert into storage.buckets (id, name, public)
values ('case-evidence', 'case-evidence', false)
on conflict (id) do nothing;
