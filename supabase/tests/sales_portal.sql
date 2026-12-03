-- Isolated PostgreSQL test database only. Never run in a real Supabase project.
-- Minimal stand-ins for the Supabase tables the sales-portal migration uses,
-- then the migration itself, then checks.
\set ON_ERROR_STOP on
do $$ begin
  if not exists(select 1 from pg_roles where rolname='anon') then create role anon; end if;
  if not exists(select 1 from pg_roles where rolname='authenticated') then create role authenticated; end if;
  if not exists(select 1 from pg_roles where rolname='service_role') then create role service_role bypassrls; end if;
end $$;
create extension if not exists pgcrypto;
create schema if not exists extensions;
create or replace function extensions.digest(data text, kind text) returns bytea
language sql immutable as $$ select public.digest(data, kind) $$;

create schema auth;
create table auth.users(id uuid primary key, email text, phone text, deleted_at timestamptz,
  last_sign_in_at timestamptz, created_at timestamptz default now());
create table public.profiles(id uuid primary key references auth.users, email text, full_name text default '',
  phone text, account_type text default 'unselected');
create table public.breezy_schema_versions(version text primary key);
create table public.breezy_workspaces(id uuid primary key default gen_random_uuid(), owner_user_id uuid references auth.users,
  name text, subscription_code text default upper(substr(md5(random()::text), 1, 12)), status text default 'active',
  created_at timestamptz default now());
create table public.breezy_workspace_members(id uuid primary key default gen_random_uuid(), workspace_id uuid references breezy_workspaces,
  user_id uuid references auth.users, role text, permissions text[] default '{}', status text default 'active',
  invited_by uuid, joined_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now(),
  unique(workspace_id, user_id));
create table public.breezy_workspace_invitations(id uuid primary key default gen_random_uuid(), workspace_id uuid, email text,
  role text, permissions text[] default '{}', token_hash text, invited_by uuid, status text default 'pending',
  expires_at timestamptz, accepted_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now());
create unique index on public.breezy_workspace_invitations (workspace_id, (lower(email))) where status = 'pending';
create table public.breezy_subscriptions(workspace_id uuid unique, plan_key text default 'free', status text default 'trialing',
  current_period_ends_at timestamptz, included_seats int default 3, extra_seats int default 0);
create table public.breezy_workspace_settings(workspace_id uuid primary key, setup jsonb);
create table public.breezy_credit_accounts(workspace_id uuid primary key, free_credits_granted int default 20,
  free_credits_used int default 0, monthly_credits_remaining int default 0, topup_credits_remaining int default 0);
create table public.breezy_payment_orders(id uuid primary key default gen_random_uuid(), workspace_id uuid, requested_by uuid,
  provider_order_id text unique, plan_key text, amount_paise int, currency text, credits int, duration_months int,
  status text default 'created', refunded_paise int default 0, paid_at timestamptz, created_at timestamptz default now());
create table public.breezy_payment_links(id uuid primary key default gen_random_uuid(), workspace_id uuid references breezy_workspaces,
  created_by uuid, provider_link_id text unique, short_url text, description text, base_amount_paise int, gst_amount_paise int,
  amount_paise int, credits int, duration_months int, status text default 'created', provider_order_id text,
  provider_payment_id text, paid_at timestamptz, created_at timestamptz default now(), updated_at timestamptz default now());
create function public.breezy_additional_seats_reserved(target_workspace_id uuid) returns integer
language sql as $$
  select (select count(*)::int from public.breezy_workspace_members m
          where m.workspace_id = target_workspace_id and m.role <> 'owner' and m.status in ('active', 'invited'))
       + (select count(*)::int from public.breezy_workspace_invitations i
          where i.workspace_id = target_workspace_id and i.status = 'pending');
$$;
-- Stand-in for fulfilment: mark the order paid and extend the subscription.
create function public.breezy_apply_razorpay_payment(order_id text, payment_id text, event_id text, event_type text)
returns jsonb language plpgsql as $$
declare o public.breezy_payment_orders;
begin
  update public.breezy_payment_orders set status = 'paid', paid_at = now() where provider_order_id = order_id returning * into o;
  update public.breezy_subscriptions set plan_key = o.plan_key, status = 'active' where workspace_id = o.workspace_id;
  return jsonb_build_object('plan_key', o.plan_key, 'credits_added', o.credits);
end $$;

\i supabase/migrations/202612030001_sales_portal.sql
-- Re-runnable.
\i supabase/migrations/202612030001_sales_portal.sql

-- Fixture: admin, two reps, a client owner, an existing user.
insert into auth.users(id, email, phone) values
  ('00000000-0000-0000-0000-0000000000a1', 'admin@chanax.in', null),
  ('00000000-0000-0000-0000-0000000000b1', 'rep1@chanax.in', '919800000001'),
  ('00000000-0000-0000-0000-0000000000b2', 'rep2@chanax.in', null),
  ('00000000-0000-0000-0000-0000000000c1', null, '919811111111'),
  ('00000000-0000-0000-0000-0000000000d1', 'staff@vendor.in', null);
insert into public.profiles(id, full_name, phone) values
  ('00000000-0000-0000-0000-0000000000a1', 'Admin', null),
  ('00000000-0000-0000-0000-0000000000b1', 'Rep One', '+919800000001'),
  ('00000000-0000-0000-0000-0000000000b2', 'Rep Two', null),
  ('00000000-0000-0000-0000-0000000000c1', 'Ravi Owner', '+919811111111'),
  ('00000000-0000-0000-0000-0000000000d1', 'Staff', null);
insert into public.breezy_workspaces(id, owner_user_id, name) values
  ('00000000-0000-0000-0000-00000000c0c0', '00000000-0000-0000-0000-0000000000c1', 'Ravi Owner');
insert into public.breezy_workspace_members(workspace_id, user_id, role, joined_at) values
  ('00000000-0000-0000-0000-00000000c0c0', '00000000-0000-0000-0000-0000000000c1', 'owner', now());
insert into public.breezy_subscriptions(workspace_id) values ('00000000-0000-0000-0000-00000000c0c0');
insert into public.breezy_credit_accounts(workspace_id, free_credits_used) values ('00000000-0000-0000-0000-00000000c0c0', 5);

do $$
declare
  found jsonb;
  rep jsonb;
  report jsonb;
  detail jsonb;
  invited jsonb;
  rejected boolean;
begin
  -- Account lookup by phone (with or without +), by email, and no match.
  found := public.chanax_find_account('+91 98111 11111', null);
  assert found ->> 'user_id' = '00000000-0000-0000-0000-0000000000c1' and found ->> 'matched_by' = 'phone', 'find by phone';
  assert found ->> 'workspace_id' = '00000000-0000-0000-0000-00000000c0c0', 'find returns workspace';
  assert (public.chanax_find_account(null, 'STAFF@vendor.in') ->> 'matched_by') = 'email', 'find by email';
  assert public.chanax_find_account('919999999999', 'nobody@x.in') is null, 'no match is null';

  -- Admin adds reps; validation.
  rep := public.chanax_admin_save_sales_rep('00000000-0000-0000-0000-0000000000b1', 'Rep One', 10, true, '00000000-0000-0000-0000-0000000000a1');
  assert (rep ->> 'commission_percent')::numeric = 10 and (rep ->> 'active')::boolean, 'rep saved';
  perform public.chanax_admin_save_sales_rep('00000000-0000-0000-0000-0000000000b2', '', 5, true, '00000000-0000-0000-0000-0000000000a1');
  assert public.chanax_sales_rep_profile('00000000-0000-0000-0000-0000000000b2') ->> 'full_name' = 'Rep Two', 'falls back to profile name';
  assert public.chanax_sales_rep_profile('00000000-0000-0000-0000-0000000000d1') is null, 'non-rep has no profile';
  rejected := false;
  begin perform public.chanax_admin_save_sales_rep('00000000-0000-0000-0000-0000000000b2', '', 120, true, null);
  exception when others then rejected := true; end;
  assert rejected, 'commission over 100 rejected';

  -- Rep 1 links the client; nobody can link it twice.
  perform public.chanax_sales_link_client('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0c0');
  rejected := false;
  begin perform public.chanax_sales_link_client('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-00000000c0c0');
  exception when unique_violation then rejected := true; end;
  assert rejected, 'client cannot be linked twice';

  -- Lists are scoped to the rep.
  assert jsonb_array_length(public.chanax_sales_clients('00000000-0000-0000-0000-0000000000b1')) = 1, 'rep1 sees client';
  assert jsonb_array_length(public.chanax_sales_clients('00000000-0000-0000-0000-0000000000b2')) = 0, 'rep2 sees none';
  assert jsonb_array_length(public.chanax_sales_clients(null)) = 1, 'admin sees all';
  rejected := false;
  begin perform public.chanax_sales_client_detail('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-00000000c0c0');
  exception when no_data_found then rejected := true; end;
  assert rejected, 'rep2 cannot open rep1 client';

  detail := public.chanax_sales_client_detail('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0c0');
  assert (detail ->> 'credits_remaining')::int = 15, 'credits balance';
  assert (detail ->> 'setup_completed')::boolean = false, 'setup pending';
  assert jsonb_array_length(detail -> 'members') = 1, 'owner listed';

  -- Users: an existing account joins directly, a new email gets an invitation.
  invited := public.chanax_sales_invite_user('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0c0', 'Staff@Vendor.in', 'accountant');
  assert invited ->> 'kind' = 'member', 'existing user joins';
  invited := public.chanax_sales_invite_user('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0c0', 'new@vendor.in', 'viewer');
  assert invited ->> 'kind' = 'invitation', 'new email invited';
  rejected := false;
  begin perform public.chanax_sales_invite_user('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0c0', 'third@vendor.in', 'viewer');
  exception when raise_exception then rejected := true; end;
  assert rejected, 'seat limit applies';
  rejected := false;
  begin perform public.chanax_sales_invite_user('00000000-0000-0000-0000-0000000000b2', '00000000-0000-0000-0000-00000000c0c0', 'x@vendor.in', 'viewer');
  exception when no_data_found then rejected := true; end;
  assert rejected, 'other rep cannot add users';
  rejected := false;
  begin perform public.chanax_sales_invite_user('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0c0', 'x@vendor.in', 'owner');
  exception when invalid_parameter_value then rejected := true; end;
  assert rejected, 'cannot add an owner';
  perform public.chanax_sales_revoke_invitation('00000000-0000-0000-0000-00000000c0c0', 'NEW@vendor.in');
  detail := public.chanax_sales_client_detail('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0c0');
  assert jsonb_array_length(detail -> 'members') = 2 and jsonb_array_length(detail -> 'invitations') = 0, 'members and invitations';

  -- A sold annual plan settles with its plan name and earns commission on the base price.
  insert into public.breezy_payment_links(workspace_id, created_by, provider_link_id, description, base_amount_paise,
    gst_amount_paise, amount_paise, credits, duration_months, sales_rep_id, plan_key, commission_percent)
  values ('00000000-0000-0000-0000-00000000c0c0', '00000000-0000-0000-0000-0000000000b1', 'plink_1', 'ChanaX Annual',
    149900, 26982, 176882, 2160, 12, '00000000-0000-0000-0000-0000000000b1', 'annual', 10);
  perform public.breezy_settle_payment_link('plink_1', 'order_1', 'pay_1', 176882);
  assert (select plan_key from public.breezy_payment_orders where provider_order_id = 'order_1') = 'annual', 'order keeps plan';
  assert (select plan_key from public.breezy_subscriptions where workspace_id = '00000000-0000-0000-0000-00000000c0c0') = 'annual', 'subscription updated';

  -- Admin-made custom links still settle as custom_quote.
  insert into public.breezy_payment_links(workspace_id, provider_link_id, description, base_amount_paise,
    gst_amount_paise, amount_paise, credits, duration_months)
  values ('00000000-0000-0000-0000-00000000c0c0', 'plink_2', 'Custom', 10000, 0, 10000, 50, 1);
  perform public.breezy_settle_payment_link('plink_2', 'order_2', 'pay_2', 10000);
  assert (select plan_key from public.breezy_payment_orders where provider_order_id = 'order_2') = 'custom_quote', 'custom stays custom';

  perform public.chanax_admin_record_sales_payout('00000000-0000-0000-0000-0000000000b1', 10000, 'November', null, '00000000-0000-0000-0000-0000000000a1');
  report := public.chanax_admin_sales_report();
  assert jsonb_array_length(report) = 2, 'two reps in report';
  select value into rep from jsonb_array_elements(report) where value ->> 'user_id' = '00000000-0000-0000-0000-0000000000b1';
  assert (rep ->> 'clients')::int = 1 and (rep ->> 'paid_sales')::int = 1, 'rep1 counts';
  assert (rep ->> 'commission_earned_paise')::int = 14990, 'commission is 10% of base';
  assert (rep ->> 'commission_paid_paise')::int = 10000 and (rep ->> 'commission_owed_paise')::int = 4990, 'owed after payout';
  assert jsonb_array_length(rep -> 'payouts') = 1, 'payout listed';

  detail := public.chanax_sales_client_detail('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0c0');
  assert jsonb_array_length(detail -> 'payments') = 2 and (detail ->> 'paid_total_paise')::int = 186882, 'payment history';
  assert (select count(*) from jsonb_array_elements(detail -> 'payment_links') l where (l ->> 'sold_by_me')::boolean) = 1, 'rep link marked';

  -- A deactivated rep can no longer add clients or users.
  perform public.chanax_admin_save_sales_rep('00000000-0000-0000-0000-0000000000b1', '', 10, false, null);
  rejected := false;
  begin perform public.chanax_sales_invite_user('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0c0', 'y@vendor.in', 'viewer');
  exception when insufficient_privilege then rejected := true; end;
  assert rejected, 'inactive rep blocked';
end $$;

-- API roles cannot touch the new tables or functions.
do $$ begin
  assert not has_table_privilege('authenticated', 'public.chanax_sales_reps', 'select'), 'reps table private';
  assert not has_table_privilege('anon', 'public.chanax_sales_clients', 'select'), 'clients table private';
  assert not has_function_privilege('authenticated', 'public.chanax_sales_clients(uuid)', 'execute'), 'rpc private';
  assert has_function_privilege('service_role', 'public.chanax_admin_sales_report()', 'execute'), 'service role can report';
end $$;

select 'sales portal tests passed' as result;
