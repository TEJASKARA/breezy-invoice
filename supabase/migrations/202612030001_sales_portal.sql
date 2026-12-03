-- Sales portal: field sales reps sign up vendors as ChanaX clients.
--
-- * Platform admins add sales reps (with a commission %) and record payouts.
-- * A rep creates the client's login, completes the business setup, adds
--   users, and sends Razorpay payment links for the standard plans.
-- * Paid links settle through the existing payment-link flow, so credits,
--   subscription period and billing history appear in the client's workspace.
-- * Every function is service-role only; the backend checks who is calling.
--
-- Run after 202611240002_expense_bills_upload_via_api.sql. Safe to re-run.

begin;

-- 1. Tables ------------------------------------------------------------------

create table if not exists public.chanax_sales_reps (
  user_id uuid primary key references auth.users(id) on delete cascade,
  full_name text not null default '',
  commission_percent numeric(5, 2) not null default 0
    check (commission_percent >= 0 and commission_percent <= 100),
  active boolean not null default true,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.chanax_sales_clients (
  workspace_id uuid primary key references public.breezy_workspaces(id) on delete cascade,
  sales_rep_id uuid not null references public.chanax_sales_reps(user_id) on delete restrict,
  created_at timestamptz not null default now()
);
create index if not exists chanax_sales_clients_rep_idx
  on public.chanax_sales_clients (sales_rep_id, created_at desc);

create table if not exists public.chanax_sales_commission_payouts (
  id uuid primary key default gen_random_uuid(),
  sales_rep_id uuid not null references public.chanax_sales_reps(user_id) on delete restrict,
  amount_paise integer not null check (amount_paise > 0),
  note text not null default '',
  paid_on date not null default current_date,
  recorded_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists chanax_sales_payouts_rep_idx
  on public.chanax_sales_commission_payouts (sales_rep_id, paid_on desc);

-- Which rep sold a payment link, the plan, and the commission % at the time.
alter table public.breezy_payment_links
  add column if not exists sales_rep_id uuid references public.chanax_sales_reps(user_id) on delete set null,
  add column if not exists plan_key text,
  add column if not exists commission_percent numeric(5, 2)
    check (commission_percent is null or (commission_percent >= 0 and commission_percent <= 100));
create index if not exists breezy_payment_links_sales_rep_idx
  on public.breezy_payment_links (sales_rep_id) where sales_rep_id is not null;

alter table public.chanax_sales_reps enable row level security;
alter table public.chanax_sales_clients enable row level security;
alter table public.chanax_sales_commission_payouts enable row level security;
revoke all on public.chanax_sales_reps from public, anon, authenticated;
revoke all on public.chanax_sales_clients from public, anon, authenticated;
revoke all on public.chanax_sales_commission_payouts from public, anon, authenticated;
grant select, insert, update on public.chanax_sales_reps to service_role;
grant select, insert on public.chanax_sales_clients to service_role;
grant select, insert on public.chanax_sales_commission_payouts to service_role;

-- 2. Paid links keep their standard plan name in billing history ------------

create or replace function public.breezy_settle_payment_link(
  target_provider_link_id text,
  target_provider_order_id text,
  target_provider_payment_id text,
  target_amount_paise integer,
  target_event_id text default null,
  target_event_type text default 'payment_link.paid'
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  link public.breezy_payment_links;
begin
  select * into link from public.breezy_payment_links
  where provider_link_id = trim(target_provider_link_id)
  for update;
  if link.id is null then
    raise exception 'This payment link is not registered in ChanaX.' using errcode = 'P0002';
  end if;
  if coalesce(target_amount_paise, 0) <> link.amount_paise then
    raise exception 'The paid amount does not match the payment link.' using errcode = '22023';
  end if;
  if nullif(trim(target_provider_order_id), '') is null or nullif(trim(target_provider_payment_id), '') is null then
    raise exception 'Razorpay order and payment IDs are required.' using errcode = '22023';
  end if;

  insert into public.breezy_payment_orders (
    workspace_id, requested_by, provider_order_id, plan_key,
    amount_paise, currency, credits, duration_months
  ) values (
    link.workspace_id, link.created_by, trim(target_provider_order_id),
    case when link.plan_key in ('monthly', 'quarterly', 'annual', 'three_year')
      then link.plan_key else 'custom_quote' end,
    link.amount_paise, 'INR', link.credits, link.duration_months
  ) on conflict (provider_order_id) do nothing;

  update public.breezy_payment_links
  set status = 'paid',
      provider_order_id = trim(target_provider_order_id),
      provider_payment_id = trim(target_provider_payment_id),
      paid_at = coalesce(paid_at, now()),
      updated_at = now()
  where id = link.id;

  return public.breezy_apply_razorpay_payment(
    trim(target_provider_order_id), trim(target_provider_payment_id),
    target_event_id, target_event_type
  );
end;
$$;
revoke all on function public.breezy_settle_payment_link(text, text, text, integer, text, text) from public, anon, authenticated;
grant execute on function public.breezy_settle_payment_link(text, text, text, integer, text, text) to service_role;

-- 3. Account lookup (duplicate check before creating a login) ----------------

-- target_phone: digits with country code (919876543210). Either may be null.
create or replace function public.chanax_find_account(target_phone text, target_email text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  digits text := nullif(regexp_replace(coalesce(target_phone, ''), '\D', '', 'g'), '');
  normalized_email text := nullif(lower(trim(coalesce(target_email, ''))), '');
  found_id uuid;
  matched text;
begin
  if digits is not null then
    select users.id into found_id
    from auth.users users
    left join public.profiles profiles on profiles.id = users.id
    where users.deleted_at is null
      and (users.phone = digits or profiles.phone = '+' || digits)
    limit 1;
    if found_id is not null then matched := 'phone'; end if;
  end if;
  if found_id is null and normalized_email is not null then
    select id into found_id from auth.users
    where lower(email) = normalized_email and deleted_at is null
    limit 1;
    if found_id is not null then matched := 'email'; end if;
  end if;
  if found_id is null then
    return null;
  end if;
  return (
    select jsonb_build_object(
      'user_id', users.id,
      'matched_by', matched,
      'email', users.email,
      'phone', profiles.phone,
      'full_name', profiles.full_name,
      'account_type', coalesce(profiles.account_type, 'unselected'),
      'workspace_id', (select id from public.breezy_workspaces where owner_user_id = users.id limit 1)
    )
    from auth.users users
    left join public.profiles profiles on profiles.id = users.id
    where users.id = found_id
  );
end;
$$;

-- 4. Reps --------------------------------------------------------------------

create or replace function public.chanax_sales_rep_profile(target_user_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'user_id', reps.user_id,
    'full_name', coalesce(nullif(reps.full_name, ''), profiles.full_name, ''),
    'email', users.email,
    'phone', profiles.phone,
    'commission_percent', reps.commission_percent,
    'active', reps.active
  )
  from public.chanax_sales_reps reps
  join auth.users users on users.id = reps.user_id
  left join public.profiles profiles on profiles.id = reps.user_id
  where reps.user_id = target_user_id;
$$;

create or replace function public.chanax_admin_save_sales_rep(
  target_user_id uuid,
  target_full_name text,
  target_commission_percent numeric,
  target_active boolean,
  target_actor_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from auth.users where id = target_user_id and deleted_at is null) then
    raise exception 'This ChanaX account no longer exists.' using errcode = 'P0002';
  end if;
  if target_commission_percent is null or target_commission_percent < 0 or target_commission_percent > 100 then
    raise exception 'Commission must be between 0 and 100 percent.' using errcode = '22023';
  end if;
  insert into public.chanax_sales_reps (user_id, full_name, commission_percent, active, created_by)
  values (target_user_id, trim(coalesce(target_full_name, '')), target_commission_percent,
          coalesce(target_active, true), target_actor_user_id)
  on conflict (user_id) do update set
    full_name = case when trim(coalesce(target_full_name, '')) = '' then public.chanax_sales_reps.full_name
                     else trim(target_full_name) end,
    commission_percent = excluded.commission_percent,
    active = excluded.active,
    updated_at = now();
  return public.chanax_sales_rep_profile(target_user_id);
end;
$$;

create or replace function public.chanax_admin_record_sales_payout(
  target_rep_id uuid,
  target_amount_paise integer,
  target_note text,
  target_paid_on date,
  target_actor_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  payout public.chanax_sales_commission_payouts;
begin
  if not exists (select 1 from public.chanax_sales_reps where user_id = target_rep_id) then
    raise exception 'This sales rep was not found.' using errcode = 'P0002';
  end if;
  if coalesce(target_amount_paise, 0) < 1 then
    raise exception 'Enter the payout amount.' using errcode = '22023';
  end if;
  insert into public.chanax_sales_commission_payouts (sales_rep_id, amount_paise, note, paid_on, recorded_by)
  values (target_rep_id, target_amount_paise, trim(coalesce(target_note, '')),
          coalesce(target_paid_on, current_date), target_actor_user_id)
  returning * into payout;
  return to_jsonb(payout);
end;
$$;

-- Per rep: clients, paid sales, commission earned, paid out and owed.
create or replace function public.chanax_admin_sales_report()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(row_data order by row_data ->> 'full_name'), '[]'::jsonb)
  from (
    select jsonb_build_object(
      'user_id', reps.user_id,
      'full_name', coalesce(nullif(reps.full_name, ''), profiles.full_name, ''),
      'email', users.email,
      'phone', profiles.phone,
      'commission_percent', reps.commission_percent,
      'active', reps.active,
      'created_at', reps.created_at,
      'clients', (select count(*) from public.chanax_sales_clients c where c.sales_rep_id = reps.user_id),
      'paid_sales', coalesce(sales.paid_count, 0),
      'sales_base_paise', coalesce(sales.base_paise, 0),
      'sales_total_paise', coalesce(sales.total_paise, 0),
      'commission_earned_paise', coalesce(sales.commission_paise, 0),
      'commission_paid_paise', coalesce(payouts.paid_paise, 0),
      'commission_owed_paise', coalesce(sales.commission_paise, 0) - coalesce(payouts.paid_paise, 0),
      'payouts', coalesce(payouts.items, '[]'::jsonb)
    ) as row_data
    from public.chanax_sales_reps reps
    join auth.users users on users.id = reps.user_id
    left join public.profiles profiles on profiles.id = reps.user_id
    left join lateral (
      select count(*) as paid_count,
             sum(links.base_amount_paise) as base_paise,
             sum(links.amount_paise) as total_paise,
             sum(round(links.base_amount_paise * coalesce(links.commission_percent, 0) / 100))::bigint as commission_paise
      from public.breezy_payment_links links
      where links.sales_rep_id = reps.user_id and links.status = 'paid'
    ) sales on true
    left join lateral (
      select sum(p.amount_paise) as paid_paise,
             jsonb_agg(jsonb_build_object('id', p.id, 'amount_paise', p.amount_paise, 'note', p.note,
                                          'paid_on', p.paid_on, 'created_at', p.created_at)
                       order by p.paid_on desc, p.created_at desc) as items
      from public.chanax_sales_commission_payouts p
      where p.sales_rep_id = reps.user_id
    ) payouts on true
  ) report;
$$;

-- 5. Clients -----------------------------------------------------------------

create or replace function public.chanax_sales_link_client(target_rep_id uuid, target_workspace_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.chanax_sales_reps where user_id = target_rep_id and active) then
    raise exception 'Your sales access is not active.' using errcode = '42501';
  end if;
  if exists (select 1 from public.chanax_sales_clients where workspace_id = target_workspace_id) then
    raise exception 'This client is already linked to a sales rep.' using errcode = '23505';
  end if;
  insert into public.chanax_sales_clients (workspace_id, sales_rep_id)
  values (target_workspace_id, target_rep_id);
end;
$$;

-- One client card: used for the list and the detail view.
create or replace function public.chanax_sales_client_summary(target_workspace_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'workspace_id', workspace.id,
    'workspace_name', workspace.name,
    'subscription_code', workspace.subscription_code,
    'workspace_status', workspace.status,
    'sales_rep_id', clients.sales_rep_id,
    'linked_at', clients.created_at,
    'owner_user_id', workspace.owner_user_id,
    'owner_name', profiles.full_name,
    'owner_email', users.email,
    'owner_phone', profiles.phone,
    'last_sign_in_at', users.last_sign_in_at,
    'setup_completed', settings.setup is not null,
    'firm_name', settings.setup ->> 'firmName',
    'gstin', nullif(settings.setup ->> 'gstin', ''),
    'plan_key', subscriptions.plan_key,
    'subscription_status', subscriptions.status,
    'current_period_ends_at', subscriptions.current_period_ends_at,
    'credits_remaining', coalesce(
      greatest(credits.free_credits_granted - credits.free_credits_used, 0)
      + credits.monthly_credits_remaining + credits.topup_credits_remaining, 0),
    'paid_total_paise', (
      select coalesce(sum(orders.amount_paise - orders.refunded_paise), 0)
      from public.breezy_payment_orders orders
      where orders.workspace_id = workspace.id and orders.status in ('paid', 'refunded')
    )
  )
  from public.breezy_workspaces workspace
  join public.chanax_sales_clients clients on clients.workspace_id = workspace.id
  join auth.users users on users.id = workspace.owner_user_id
  left join public.profiles profiles on profiles.id = workspace.owner_user_id
  left join public.breezy_workspace_settings settings on settings.workspace_id = workspace.id
  left join public.breezy_subscriptions subscriptions on subscriptions.workspace_id = workspace.id
  left join public.breezy_credit_accounts credits on credits.workspace_id = workspace.id
  where workspace.id = target_workspace_id;
$$;

-- target_rep_id null = every rep's clients (platform admin).
create or replace function public.chanax_sales_clients(target_rep_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(public.chanax_sales_client_summary(clients.workspace_id)
                            order by clients.created_at desc), '[]'::jsonb)
  from public.chanax_sales_clients clients
  where target_rep_id is null or clients.sales_rep_id = target_rep_id;
$$;

-- Full client view. Raises unless the workspace is this rep's client.
create or replace function public.chanax_sales_client_detail(target_rep_id uuid, target_workspace_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.chanax_sales_clients
    where workspace_id = target_workspace_id and sales_rep_id = target_rep_id
  ) then
    raise exception 'This client was not found in your accounts.' using errcode = 'P0002';
  end if;

  return public.chanax_sales_client_summary(target_workspace_id) || jsonb_build_object(
    'members', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'user_id', members.user_id,
        'full_name', profiles.full_name,
        'email', users.email,
        'phone', profiles.phone,
        'role', members.role,
        'status', members.status,
        'joined_at', members.joined_at
      ) order by (members.role = 'owner') desc, members.created_at), '[]'::jsonb)
      from public.breezy_workspace_members members
      join auth.users users on users.id = members.user_id
      left join public.profiles profiles on profiles.id = members.user_id
      where members.workspace_id = target_workspace_id and members.status <> 'disabled'
    ),
    'invitations', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', invitations.id,
        'email', invitations.email,
        'role', invitations.role,
        'expires_at', invitations.expires_at,
        'created_at', invitations.created_at
      ) order by invitations.created_at desc), '[]'::jsonb)
      from public.breezy_workspace_invitations invitations
      where invitations.workspace_id = target_workspace_id
        and invitations.status = 'pending' and invitations.expires_at > now()
    ),
    'payment_links', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', links.id,
        'plan_key', links.plan_key,
        'description', links.description,
        'amount_paise', links.amount_paise,
        'base_amount_paise', links.base_amount_paise,
        'gst_amount_paise', links.gst_amount_paise,
        'credits', links.credits,
        'duration_months', links.duration_months,
        'short_url', links.short_url,
        'status', links.status,
        'paid_at', links.paid_at,
        'created_at', links.created_at,
        'sold_by_me', links.sales_rep_id = target_rep_id
      ) order by links.created_at desc), '[]'::jsonb)
      from public.breezy_payment_links links
      where links.workspace_id = target_workspace_id
    ),
    'payments', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', orders.id,
        'plan_key', orders.plan_key,
        'amount_paise', orders.amount_paise,
        'credits', orders.credits,
        'duration_months', orders.duration_months,
        'status', orders.status,
        'refunded_paise', orders.refunded_paise,
        'paid_at', orders.paid_at,
        'created_at', orders.created_at
      ) order by orders.created_at desc), '[]'::jsonb)
      from public.breezy_payment_orders orders
      where orders.workspace_id = target_workspace_id and orders.status <> 'created'
    )
  );
end;
$$;

-- Add a user to a client's workspace on the owner's behalf. Same rules as the
-- owner's own team invitation (seat limit, roles); recorded as invited by the rep.
create or replace function public.chanax_sales_invite_user(
  target_rep_id uuid,
  target_workspace_id uuid,
  target_email text,
  target_role text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  normalized_email text := lower(trim(coalesce(target_email, '')));
  invited_user_id uuid;
  record_id uuid;
  additional_seat_limit integer;
  additional_seats_reserved integer;
  already_reserved boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(target_workspace_id::text, 0));

  if not exists (select 1 from public.chanax_sales_reps where user_id = target_rep_id and active) then
    raise exception 'Your sales access is not active.' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.chanax_sales_clients
    where workspace_id = target_workspace_id and sales_rep_id = target_rep_id
  ) then
    raise exception 'This client was not found in your accounts.' using errcode = 'P0002';
  end if;
  if normalized_email !~* '^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$' then
    raise exception 'Enter a valid email address.' using errcode = '22023';
  end if;
  if target_role not in ('admin', 'hr', 'accountant', 'viewer') then
    raise exception 'The selected role is not valid.' using errcode = '22023';
  end if;

  select id into invited_user_id from auth.users where lower(email) = normalized_email limit 1;
  already_reserved := exists (
    select 1 from public.breezy_workspace_invitations
    where workspace_id = target_workspace_id and lower(email) = normalized_email and status = 'pending'
  ) or (invited_user_id is not null and exists (
    select 1 from public.breezy_workspace_members
    where workspace_id = target_workspace_id and user_id = invited_user_id and status in ('active', 'invited')
  ));

  select greatest(included_seats - 1, 2) + extra_seats
  into additional_seat_limit
  from public.breezy_subscriptions
  where workspace_id = target_workspace_id;

  additional_seats_reserved := public.breezy_additional_seats_reserved(target_workspace_id);
  if not already_reserved and additional_seats_reserved >= coalesce(additional_seat_limit, 2) then
    raise exception 'Both included additional-user seats are already used. The client needs an additional seat before adding another user.' using errcode = 'P0001';
  end if;

  if invited_user_id is not null then
    if exists (select 1 from public.breezy_workspaces where id = target_workspace_id and owner_user_id = invited_user_id) then
      raise exception 'This email already belongs to the workspace owner.' using errcode = '22023';
    end if;
    insert into public.breezy_workspace_members
      (workspace_id, user_id, role, permissions, status, invited_by, joined_at)
    values
      (target_workspace_id, invited_user_id, target_role, '{}'::text[], 'active', target_rep_id, now())
    on conflict (workspace_id, user_id) do update set
      role = excluded.role, permissions = excluded.permissions, status = 'active', invited_by = excluded.invited_by,
      joined_at = coalesce(public.breezy_workspace_members.joined_at, now()), updated_at = now()
    returning id into record_id;

    update public.breezy_workspace_invitations
    set status = 'accepted', accepted_at = coalesce(accepted_at, now()), updated_at = now()
    where workspace_id = target_workspace_id and lower(email) = normalized_email and status = 'pending';

    return jsonb_build_object('kind', 'member', 'id', record_id, 'email', normalized_email);
  end if;

  insert into public.breezy_workspace_invitations
    (workspace_id, email, role, permissions, token_hash, invited_by, status, expires_at)
  values
    (target_workspace_id, normalized_email, target_role, '{}'::text[],
     encode(extensions.digest(gen_random_uuid()::text || clock_timestamp()::text, 'sha256'), 'hex'),
     target_rep_id, 'pending', now() + interval '7 days')
  on conflict (workspace_id, (lower(email))) where status = 'pending'
  do update set role = excluded.role, permissions = excluded.permissions, token_hash = excluded.token_hash,
    invited_by = excluded.invited_by, expires_at = excluded.expires_at, updated_at = now()
  returning id into record_id;
  return jsonb_build_object('kind', 'invitation', 'id', record_id, 'email', normalized_email);
end;
$$;

-- Undo a pending invitation whose email could not be sent.
create or replace function public.chanax_sales_revoke_invitation(target_workspace_id uuid, target_email text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.breezy_workspace_invitations
  set status = 'revoked', updated_at = now()
  where workspace_id = target_workspace_id
    and lower(email) = lower(trim(target_email))
    and status = 'pending';
$$;

-- 6. Grants ------------------------------------------------------------------

revoke all on function public.chanax_find_account(text, text) from public, anon, authenticated;
revoke all on function public.chanax_sales_rep_profile(uuid) from public, anon, authenticated;
revoke all on function public.chanax_admin_save_sales_rep(uuid, text, numeric, boolean, uuid) from public, anon, authenticated;
revoke all on function public.chanax_admin_record_sales_payout(uuid, integer, text, date, uuid) from public, anon, authenticated;
revoke all on function public.chanax_admin_sales_report() from public, anon, authenticated;
revoke all on function public.chanax_sales_link_client(uuid, uuid) from public, anon, authenticated;
revoke all on function public.chanax_sales_client_summary(uuid) from public, anon, authenticated;
revoke all on function public.chanax_sales_clients(uuid) from public, anon, authenticated;
revoke all on function public.chanax_sales_client_detail(uuid, uuid) from public, anon, authenticated;
revoke all on function public.chanax_sales_invite_user(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.chanax_sales_revoke_invitation(uuid, text) from public, anon, authenticated;

grant execute on function public.chanax_find_account(text, text) to service_role;
grant execute on function public.chanax_sales_rep_profile(uuid) to service_role;
grant execute on function public.chanax_admin_save_sales_rep(uuid, text, numeric, boolean, uuid) to service_role;
grant execute on function public.chanax_admin_record_sales_payout(uuid, integer, text, date, uuid) to service_role;
grant execute on function public.chanax_admin_sales_report() to service_role;
grant execute on function public.chanax_sales_link_client(uuid, uuid) to service_role;
grant execute on function public.chanax_sales_client_summary(uuid) to service_role;
grant execute on function public.chanax_sales_clients(uuid) to service_role;
grant execute on function public.chanax_sales_client_detail(uuid, uuid) to service_role;
grant execute on function public.chanax_sales_invite_user(uuid, uuid, text, text) to service_role;
grant execute on function public.chanax_sales_revoke_invitation(uuid, text) to service_role;

insert into public.breezy_schema_versions(version)
values ('2026-12-03-sales-portal')
on conflict (version) do nothing;

commit;

notify pgrst, 'reload schema';
