-- ==============================================================================
-- Aetheio Supabase Database Schema
-- Production-ready PostgreSQL DDL with Row Level Security (RLS) & Performance Indexes
-- ==============================================================================

-- 1. EXTENSIONS
create extension if not exists "uuid-ossp";

-- 2. PROFILES (Users) TABLE
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text default '',
  email text,
  admin boolean default false,
  language text default 'english',
  default_mode text default 'research',
  banned boolean default false,
  banned_reason text,
  session_count int default 0,
  first_seen_at bigint,
  custom_instructions text default '',
  personality_preset text,
  follow_up_suggestions_enabled boolean default false,
  created_at timestamptz default timezone('utc'::text, now()) not null,
  updated_at timestamptz default timezone('utc'::text, now()) not null
);

-- Index for searching users by email prefix / lookup
create index if not exists idx_profiles_email on public.profiles (email);
create index if not exists idx_profiles_admin on public.profiles (admin) where admin = true;

-- 3. ADMIN CHECK HELPER FUNCTION (Security Definer with isolated search_path)
create or replace function public.is_admin()
returns boolean
language sql
security definer
set search_path = ''
stable
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and admin = true
  );
$$;

revoke execute on function public.is_admin() from public;
grant execute on function public.is_admin() to authenticated, anon;

-- 4. AUTO PROFILE CREATION TRIGGER ON AUTH SIGNUP
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, name, email, first_seen_at)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', new.raw_user_meta_data->>'name', split_part(new.email, '@', 1)),
    new.email,
    extract(epoch from now()) * 1000
  )
  on conflict (id) do update
  set email = excluded.email,
      name = coalesce(nullif(public.profiles.name, ''), excluded.name),
      updated_at = timezone('utc'::text, now());
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- 4b. PRIVILEGE PROTECTION TRIGGER (blocks client-side self-elevation to admin/tier)
create or replace function public.protect_profile_privileged_fields()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role text;
  v_claims jsonb;
begin
  begin
    v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
    v_role := v_claims ->> 'role';
  exception when others then
    v_role := null;
  end;

  -- Allow service_role and verified administrators to update admin and ban status
  if v_role is distinct from 'service_role' and not public.is_admin() then
    new.admin := old.admin;
    new.banned := old.banned;
    new.banned_reason := old.banned_reason;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_protect_profile_privileged_fields on public.profiles;
create trigger trg_protect_profile_privileged_fields
  before update on public.profiles
  for each row execute function public.protect_profile_privileged_fields();

-- 5. BANNED EMAILS
create table if not exists public.banned_emails (
  email text primary key,
  reason text,
  banned_at bigint not null
);

-- 11. AUDIT LOGS
create table if not exists public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  action text not null,
  target_id text,
  actor_email text,
  timestamp bigint not null,
  details jsonb default '{}'::jsonb
);

create index if not exists idx_audit_logs_timestamp on public.audit_logs (timestamp desc);

-- 12. APP CONFIG (Version & Maintenance)
create table if not exists public.app_config (
  id text primary key,
  version text not null,
  force boolean default false,
  message text,
  signup_count int default 0,
  max_signups int default 0,
  updated_at timestamptz default timezone('utc'::text, now()) not null
);

insert into public.app_config (id, version, force, message)
values ('app', '1.1.2', false, 'System normal')
on conflict (id) do nothing;

-- 14. BUG REPORTS (Errors & User Feedback)
create table if not exists public.bug_reports (
  id text primary key,
  message text not null,
  stack text,
  component_stack text,
  source text not null,
  severity text not null,
  status text not null default 'open',
  category text default 'auto',
  user_id uuid references auth.users(id) on delete set null,
  user_email text,
  user_name text,
  url text,
  user_agent text,
  app_version text,
  platform text,
  console_logs jsonb default '[]'::jsonb,
  count int default 1,
  created_at bigint not null,
  updated_at bigint not null,
  resolved_at bigint,
  resolved_by text
);

create index if not exists idx_bug_reports_created on public.bug_reports (created_at desc);
create index if not exists idx_bug_reports_status on public.bug_reports (status);

-- 15. USER MEMORIES (Synced for authenticated users; guests remain local-only)
create table if not exists public.user_memories (
  user_id uuid primary key references auth.users(id) on delete cascade,
  user_entries jsonb not null default '[]'::jsonb,
  memory_entries jsonb not null default '[]'::jsonb,
  updated_at bigint not null default (extract(epoch from now()) * 1000)::bigint
);

-- 16. USER CALENDAR EVENTS (Permanent dates & temporary schedules/reminders)
create table if not exists public.user_calendar_events (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  notes text not null default '',
  date text not null,
  time text,
  end_time text,
  kind text not null default 'temporary' check (kind in ('temporary', 'permanent')),
  recurrence text not null default 'none' check (recurrence in ('none', 'yearly')),
  category text not null default 'general' check (category in ('general', 'birthday', 'anniversary', 'deadline', 'meeting', 'reminder')),
  reminder_minutes_before int,
  reminded_at bigint,
  status text not null default 'upcoming' check (status in ('upcoming', 'pending_checkin', 'completed')),
  check_in_asked_at bigint,
  created_by text not null default 'user' check (created_by in ('user', 'ai')),
  created_at bigint not null,
  updated_at bigint not null
);

create index if not exists idx_user_calendar_events_user_date on public.user_calendar_events (user_id, date);
create index if not exists idx_user_calendar_events_user_kind on public.user_calendar_events (user_id, kind);
create index if not exists idx_user_calendar_events_user_status on public.user_calendar_events (user_id, status);

-- 17. USER NOTES (Agentic notes synced for authenticated users)
create table if not exists public.user_notes (
  id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  content text not null default '',
  tags jsonb not null default '[]'::jsonb,
  pinned boolean not null default false,
  created_by text not null default 'user' check (created_by in ('user', 'ai')),
  created_at bigint not null,
  updated_at bigint not null
);

create index if not exists idx_user_notes_user_updated on public.user_notes (user_id, updated_at desc);
create index if not exists idx_user_notes_user_pinned on public.user_notes (user_id, pinned);

-- The AI Hub tables (aihub_posts, aihub_tools) and the public 'aihub' storage
-- bucket were removed from the product. On databases created before that,
-- drop them manually:
--   drop table if exists public.aihub_posts;
--   drop table if exists public.aihub_tools;
--   delete from storage.buckets where id = 'aihub';

-- ==============================================================================
-- ROW LEVEL SECURITY (RLS) POLICIES
-- Strict, performant policies following Supabase Best Practices
-- ==============================================================================

-- Enable RLS on all exposed tables
alter table public.profiles enable row level security;
alter table public.banned_emails enable row level security;
alter table public.audit_logs enable row level security;
alter table public.app_config enable row level security;
alter table public.bug_reports enable row level security;
alter table public.user_memories enable row level security;
alter table public.user_calendar_events enable row level security;
alter table public.user_notes enable row level security;

-- -----------------------------------------------------------------------------
-- PROFILES POLICIES
-- -----------------------------------------------------------------------------
create policy "profiles_select_owner_or_admin"
  on public.profiles for select
  to authenticated
  using ( (select auth.uid()) = id or public.is_admin() );

create policy "profiles_insert_owner_or_admin"
  on public.profiles for insert
  to authenticated
  with check ( (select auth.uid()) = id or public.is_admin() );

create policy "profiles_update_owner_or_admin"
  on public.profiles for update
  to authenticated
  using ( (select auth.uid()) = id or public.is_admin() )
  with check ( (select auth.uid()) = id or public.is_admin() );

-- -----------------------------------------------------------------------------
-- BANNED EMAILS POLICIES
-- Authenticated users may only check their own email row; admins manage the list.
-- -----------------------------------------------------------------------------
create policy "banned_emails_select_authed"
  on public.banned_emails for select
  to authenticated
  using (
    lower(email) = lower(coalesce((select auth.jwt() ->> 'email'), ''))
    or public.is_admin()
  );

create policy "banned_emails_write_admin"
  on public.banned_emails for all
  to authenticated
  using ( public.is_admin() )
  with check ( public.is_admin() );

-- -----------------------------------------------------------------------------
-- AUDIT LOGS POLICIES
-- Reads are admin-only. There is deliberately NO insert policy for
-- anon/authenticated: audit entries are written server-side (service role) or
-- by admins only. A blanket insert-with-check(true) policy let any signed-in
-- user forge audit entries (arbitrary actor_email/action) and spam the table.
-- -----------------------------------------------------------------------------
create policy "audit_logs_select_admin"
  on public.audit_logs for select
  to authenticated
  using ( public.is_admin() );

-- -----------------------------------------------------------------------------
-- APP CONFIG POLICIES
-- -----------------------------------------------------------------------------
create policy "app_config_select_all"
  on public.app_config for select
  to authenticated, anon
  using ( true );

create policy "app_config_write_admin"
  on public.app_config for all
  to authenticated
  using ( public.is_admin() )
  with check ( public.is_admin() );

-- -----------------------------------------------------------------------------
-- BUG REPORTS POLICIES
-- -----------------------------------------------------------------------------
create policy "bug_reports_select_admin"
  on public.bug_reports for select
  to authenticated
  using ( public.is_admin() );

create policy "bug_reports_insert_all"
  on public.bug_reports for insert
  to authenticated, anon
  with check (
    char_length(message) <= 10000
    and (user_id is null or user_id = (select auth.uid()))
  );

create policy "bug_reports_update_owner_or_admin"
  on public.bug_reports for update
  to authenticated
  using ( (select auth.uid()) = user_id or public.is_admin() )
  with check ( (select auth.uid()) = user_id or public.is_admin() );

create policy "bug_reports_delete_admin"
  on public.bug_reports for delete
  to authenticated
  using ( public.is_admin() );

-- -----------------------------------------------------------------------------
-- USER MEMORIES POLICIES (owner-only)
-- -----------------------------------------------------------------------------
create policy "user_memories_select_owner"
  on public.user_memories for select
  to authenticated
  using ( (select auth.uid()) = user_id );

create policy "user_memories_insert_owner"
  on public.user_memories for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

create policy "user_memories_update_owner"
  on public.user_memories for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

create policy "user_memories_delete_owner"
  on public.user_memories for delete
  to authenticated
  using ( (select auth.uid()) = user_id );

-- -----------------------------------------------------------------------------
-- USER CALENDAR EVENTS POLICIES (owner-only)
-- -----------------------------------------------------------------------------
create policy "user_calendar_events_select_owner"
  on public.user_calendar_events for select
  to authenticated
  using ( (select auth.uid()) = user_id );

create policy "user_calendar_events_insert_owner"
  on public.user_calendar_events for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

create policy "user_calendar_events_update_owner"
  on public.user_calendar_events for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

create policy "user_calendar_events_delete_owner"
  on public.user_calendar_events for delete
  to authenticated
  using ( (select auth.uid()) = user_id );

-- -----------------------------------------------------------------------------
-- USER NOTES POLICIES (owner-only)
-- -----------------------------------------------------------------------------
create policy "user_notes_select_owner"
  on public.user_notes for select
  to authenticated
  using ( (select auth.uid()) = user_id );

create policy "user_notes_insert_owner"
  on public.user_notes for insert
  to authenticated
  with check ( (select auth.uid()) = user_id );

create policy "user_notes_update_owner"
  on public.user_notes for update
  to authenticated
  using ( (select auth.uid()) = user_id )
  with check ( (select auth.uid()) = user_id );

create policy "user_notes_delete_owner"
  on public.user_notes for delete
  to authenticated
  using ( (select auth.uid()) = user_id );

grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on table public.bug_reports to authenticated;
grant insert on table public.bug_reports to anon;
grant select, insert, update, delete on table public.user_memories to authenticated;
grant select, insert, update, delete on table public.user_calendar_events to authenticated;
grant select, insert, update, delete on table public.user_notes to authenticated;

-- ==============================================================================
-- REALTIME REPLICATION CONFIGURATION
-- ==============================================================================
-- Add tables to the supabase_realtime publication
begin;
  drop publication if exists supabase_realtime;
  create publication supabase_realtime for table
    public.profiles,
    public.app_config;
commit;
