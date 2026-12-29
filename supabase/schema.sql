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

-- Helper role check for RLS policies (defined before triggers that call it)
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

-- Column-level restriction: authenticated users can only update their own name on profiles
revoke update on public.profiles from authenticated;
grant update (name) on public.profiles to authenticated;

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
  with check (
    (select auth.uid()) is not null
    and owner_id = (select auth.uid())
    and status = 'drafted'
    and is_simulated = true
    and auto_escalated_at is null
  );
drop policy if exists "cases_update_staff_or_owner_limited" on cases;
create policy "cases_update_staff_or_owner_limited" on cases
  for update to authenticated
  using (owner_id = (select auth.uid()) or current_user_role() in ('officer', 'admin'))
  with check (owner_id = (select auth.uid()) or current_user_role() in ('officer', 'admin'));

-- reports: citizens see only their own; can only insert onto cases they own (or staff)
drop policy if exists "reports_select_own_or_staff" on reports;
create policy "reports_select_own_or_staff" on reports
  for select to authenticated
  using (user_id = (select auth.uid()) or current_user_role() in ('officer', 'admin'));
drop policy if exists "reports_insert_own" on reports;
create policy "reports_insert_own" on reports
  for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (
      current_user_role() in ('officer', 'admin')
      or exists (select 1 from public.cases c where c.id = reports.case_id and c.owner_id = (select auth.uid()))
    )
  );

-- department_replies: visible to case owner/reporter or staff; insert only by officer/admin (qualified outer column!)
drop policy if exists "replies_select_case_party" on department_replies;
create policy "replies_select_case_party" on department_replies
  for select to authenticated
  using (
    current_user_role() in ('officer', 'admin')
    or exists (select 1 from public.cases c where c.id = department_replies.case_id and c.owner_id = (select auth.uid()))
    or exists (select 1 from public.reports r where r.case_id = department_replies.case_id and r.user_id = (select auth.uid()))
  );
drop policy if exists "replies_insert_staff" on department_replies;
create policy "replies_insert_staff" on department_replies
  for insert to authenticated
  with check (
    current_user_role() in ('officer', 'admin')
    and actor_id = (select auth.uid())
    and (approved_by is null or approved_by = (select auth.uid()))
  );

-- evidence_photos: visible to case owner/reporter or staff (qualified outer column!)
drop policy if exists "evidence_select_case_party" on evidence_photos;
create policy "evidence_select_case_party" on evidence_photos
  for select to authenticated
  using (
    uploaded_by = (select auth.uid())
    or current_user_role() in ('officer', 'admin')
    or exists (select 1 from public.cases c where c.id = evidence_photos.case_id and c.owner_id = (select auth.uid()))
    or exists (select 1 from public.reports r where r.case_id = evidence_photos.case_id and r.user_id = (select auth.uid()))
  );
drop policy if exists "evidence_insert_party" on evidence_photos;
create policy "evidence_insert_party" on evidence_photos
  for insert to authenticated
  with check (
    uploaded_by = (select auth.uid())
    and (
      current_user_role() in ('officer', 'admin')
      or exists (select 1 from public.cases c where c.id = evidence_photos.case_id and c.owner_id = (select auth.uid()))
      or exists (select 1 from public.reports r where r.case_id = evidence_photos.case_id and r.user_id = (select auth.uid()))
    )
  );

-- case_events: visible to case owner/reporter or staff; immutable (qualified outer column!)
drop policy if exists "events_select_case_party" on case_events;
create policy "events_select_case_party" on case_events
  for select to authenticated
  using (
    current_user_role() in ('officer', 'admin')
    or exists (select 1 from public.cases c where c.id = case_events.case_id and c.owner_id = (select auth.uid()))
    or exists (select 1 from public.reports r where r.case_id = case_events.case_id and r.user_id = (select auth.uid()))
  );

-- email_outbox: admin only
drop policy if exists "outbox_admin_only" on email_outbox;
create policy "outbox_admin_only" on email_outbox
  for select to authenticated
  using (current_user_role() = 'admin');

-- Public-safe hazards view (no raw cases.id UUID, no owner PII, security_invoker = true!)
drop view if exists public_hazards;
create view public_hazards with (security_invoker = true) as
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

-- Private Storage bucket (idempotent; public = false)
insert into storage.buckets (id, name, public)
values ('case-evidence', 'case-evidence', false)
on conflict (id) do nothing;

-- ===========================================================================
-- Reliability Extensions (Race-Proof Merge, Crash-Safe Jobs, Hash Chain)
-- ===========================================================================

-- 8. Tamper-evident hash chain columns on case_events + daily fingerprints
alter table case_events
  add column if not exists prev_hash text not null default 'GENESIS',
  add column if not exists event_hash text;

create table if not exists daily_fingerprints (
  day date primary key,
  latest_event_id bigint not null,
  chain_head_hash text not null,
  event_count integer not null,
  published_at timestamptz not null default now()
);

alter table daily_fingerprints enable row level security;
drop policy if exists "fingerprints_public_read" on daily_fingerprints;
create policy "fingerprints_public_read" on daily_fingerprints
  for select using (true);

create or replace function compute_case_event_hash()
returns trigger
language plpgsql
set search_path = public, extensions
as $$
declare
  v_prev_hash text;
begin
  perform pg_advisory_xact_lock(hashtext('case_events_chain_lock'));
  select coalesce(event_hash, 'GENESIS') into v_prev_hash
  from public.case_events
  order by id desc
  limit 1;

  new.prev_hash := coalesce(v_prev_hash, 'GENESIS');
  -- Canonical hash aligned with lib/db.js (includes id, UTC ISO-8601 timestamp, JSON details)
  new.event_hash := encode(
    digest(
      new.prev_hash || '|' ||
      coalesce(new.id::text, '') || '|' ||
      coalesce(new.case_id::text, '') || '|' ||
      coalesce(new.event_type, '') || '|' ||
      coalesce(new.from_status, '') || '|' ||
      coalesce(new.to_status, '') || '|' ||
      coalesce(new.details::text, '{}') || '|' ||
      to_char(new.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
      'sha256'
    ),
    'hex'
  );
  return new;
end;
$$;

drop trigger if exists trg_case_event_hash on case_events;
create trigger trg_case_event_hash
  before insert on case_events
  for each row execute function compute_case_event_hash();

-- 9. Race-proof merging: advisory lock by category + PostGIS ST_DWithin search
create or replace function merge_or_create_case(
  p_owner_id uuid,
  p_category text,
  p_department text,
  p_title text,
  p_description text,
  p_lat double precision,
  p_lng double precision,
  p_radius_m double precision default 250,
  p_is_hazard boolean default false,
  p_sla_hours integer default 72,
  p_location_label text default '',
  p_area_key text default '',
  p_photo_path text default null,
  p_photo_hash text default null
)
returns table (
  out_case_id uuid,
  out_report_id uuid,
  out_attached boolean
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_case_id uuid;
  v_report_id uuid;
  v_attached boolean := false;
  v_point geography(point, 4326);
begin
  -- Serialize concurrent reports for the same category + department inside one transaction
  perform pg_advisory_xact_lock(hashtext(lower(coalesce(p_category, '') || '|' || coalesce(p_department, ''))));

  if p_lat is not null and p_lng is not null then
    v_point := ST_SetSRID(ST_MakePoint(p_lng, p_lat), 4326)::geography;
    select c.id into v_case_id
    from public.cases c
    where c.department = p_department
      and lower(c.category) = lower(p_category)
      and c.status <> 'verified_fixed'
      and c.owner_id = p_owner_id -- Preserve per-user private case isolation!
      and c.location is not null
      and ST_DWithin(c.location, v_point, p_radius_m)
    order by c.created_at asc
    limit 1;
  end if;

  if v_case_id is null then
    insert into public.cases (
      owner_id, title, category, department, status, is_hazard,
      location, location_label, area_key, sla_hours, due_at
    )
    values (
      p_owner_id, p_title, p_category, p_department, 'drafted', p_is_hazard,
      v_point, p_location_label, p_area_key, p_sla_hours,
      now() + make_interval(hours => greatest(1, p_sla_hours))
    )
    returning id into v_case_id;

    insert into public.case_events (case_id, actor_id, event_type, from_status, to_status, details)
    values (v_case_id, p_owner_id, 'case_created', null, 'drafted', jsonb_build_object('atomic_merge', true));
  else
    v_attached := true;
  end if;

  insert into public.reports (case_id, user_id, description, photo_path, photo_hash)
  values (v_case_id, p_owner_id, p_description, p_photo_path, p_photo_hash)
  returning id into v_report_id;

  insert into public.case_events (case_id, actor_id, event_type, details)
  values (
    v_case_id,
    p_owner_id,
    case when v_attached then 'report_attached' else 'report_created' end,
    jsonb_build_object('report_id', v_report_id)
  );

  return query select v_case_id, v_report_id, v_attached;
end;
$$;

-- 10. Crash-safe durable escalation job table (works alongside pg-boss)
create table if not exists escalation_jobs (
  id uuid primary key default gen_random_uuid(),
  case_id uuid not null references cases(id) on delete cascade,
  idempotency_key text not null unique,
  status text not null default 'queued'
    check (status in ('queued', 'in_flight', 'completed', 'failed')),
  attempts integer not null default 0,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table escalation_jobs enable row level security;
drop policy if exists "escalation_jobs_admin_only" on escalation_jobs;
create policy "escalation_jobs_admin_only" on escalation_jobs
  for select using (current_user_role() = 'admin');

-- Idempotency key on email_outbox so crash recovery never sends twice
alter table email_outbox
  add column if not exists idempotency_key text unique;

-- 11. Decision trace for "Why did this happen?" and rule replay
alter table cases
  add column if not exists rule_version text default '2.0.0',
  add column if not exists rule_source text default 'routing_rules.json',
  add column if not exists ai_suggestion jsonb,
  add column if not exists code_decision jsonb;
