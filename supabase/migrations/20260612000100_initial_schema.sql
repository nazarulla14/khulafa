create table public.branches (
    id uuid primary key default gen_random_uuid(),
    code text not null unique,
    name text not null,
    address text not null default '',
    phone text not null default '',
    status text not null default 'ACTIVE' check (status in ('ACTIVE', 'INACTIVE')),
    created_at timestamptz not null default now()
);

create table public.profiles (
    id uuid primary key references auth.users (id) on delete cascade,
    email text not null,
    username text not null,
    full_name text not null,
    role text not null default 'CASHIER' check (role in ('ADMIN', 'SUPERVISOR', 'CASHIER')),
    branch_id uuid references public.branches (id) on delete restrict,
    status text not null default 'PENDING' check (status in ('PENDING', 'ACTIVE', 'DISABLED')),
    lang text not null default 'en' check (lang in ('ta', 'en', 'bm')),
    limits jsonb not null default '{"maxSingleRM":500,"dailyMaxRM":1500,"editWindowHours":24}'::jsonb,
    created_at timestamptz not null default now(),
    constraint profiles_username_unique unique (username)
);

create table public.inward_entries (
    id uuid primary key default gen_random_uuid(),
    branch_id uuid not null references public.branches (id) on delete restrict,
    invoice_no text not null default '',
    entry_date date not null,
    product text not null check (btrim(product) <> ''),
    qty numeric(12, 3) not null check (qty > 0),
    rate numeric(12, 2) not null check (rate >= 0),
    created_by uuid references public.profiles (id) on delete restrict,
    created_by_name text not null default '',
    created_at timestamptz not null default now()
);

create table public.outward_entries (
    id uuid primary key default gen_random_uuid(),
    branch_id uuid not null references public.branches (id) on delete restrict,
    entry_date date not null,
    product text not null check (btrim(product) <> ''),
    qty numeric(12, 3) not null check (qty > 0),
    rate numeric(12, 2) not null check (rate >= 0),
    note text not null default '',
    created_by uuid references public.profiles (id) on delete restrict,
    created_by_name text not null default '',
    created_at timestamptz not null default now()
);

create table public.audit_logs (
    id uuid primary key default gen_random_uuid(),
    branch_id uuid references public.branches (id) on delete set null,
    actor_id uuid references public.profiles (id) on delete set null,
    actor_name text not null default '',
    action text not null,
    detail text not null default '',
    created_at timestamptz not null default now()
);

create index inward_entries_branch_date_idx on public.inward_entries (branch_id, entry_date);
create index outward_entries_branch_date_idx on public.outward_entries (branch_id, entry_date);
create index audit_logs_branch_created_at_idx on public.audit_logs (branch_id, created_at desc);
create unique index profiles_username_lower_idx on public.profiles (lower(username));

create function public.is_active_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select exists (
        select 1
        from public.profiles p
        where p.id = (select auth.uid())
          and p.role = 'ADMIN'
          and p.status = 'ACTIVE'
    );
$$;

create function public.has_active_branch_access(target_branch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select public.is_active_admin()
        or exists (
            select 1
            from public.profiles p
            join public.branches b on b.id = p.branch_id
            where p.id = (select auth.uid())
              and p.status = 'ACTIVE'
              and p.branch_id = target_branch_id
              and b.status = 'ACTIVE'
        );
$$;

create function public.can_manage_inventory_entry(
    target_branch_id uuid,
    entry_creator_id uuid,
    entry_created_at timestamptz
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select public.is_active_admin()
        or exists (
            select 1
            from public.profiles p
            join public.branches b on b.id = p.branch_id
            where p.id = (select auth.uid())
              and p.status = 'ACTIVE'
              and b.status = 'ACTIVE'
              and p.branch_id = target_branch_id
              and (
                  p.role = 'SUPERVISOR'
                  or (p.role = 'CASHIER' and entry_creator_id = p.id)
              )
              and entry_created_at >= now() - make_interval(
                  hours => coalesce((p.limits ->> 'editWindowHours')::integer, 24)
              )
        );
$$;

create function public.create_pending_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    requested_branch_id uuid;
    requested_username text;
    requested_name text;
begin
    requested_name := nullif(btrim(coalesce(new.raw_user_meta_data ->> 'name', '')), '');
    requested_username := nullif(lower(regexp_replace(
        coalesce(new.raw_user_meta_data ->> 'username', split_part(coalesce(new.email, ''), '@', 1)),
        '\s+', '', 'g'
    )), '');

    if coalesce(new.raw_user_meta_data ->> 'branch_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        requested_branch_id := (new.raw_user_meta_data ->> 'branch_id')::uuid;
    end if;

    insert into public.profiles (id, email, username, full_name, role, branch_id, status)
    values (
        new.id,
        coalesce(new.email, ''),
        coalesce(requested_username, 'user-' || left(new.id::text, 8)),
        coalesce(requested_name, 'New user'),
        'CASHIER',
        requested_branch_id,
        'PENDING'
    );

    return new;
end;
$$;

create trigger on_auth_user_created
    after insert on auth.users
    for each row execute function public.create_pending_profile();

create function public.enforce_inventory_entry_limits()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    profile_role text;
    profile_limits jsonb;
    profile_name text;
    max_single numeric;
    daily_max numeric;
    used_today numeric;
    entry_amount numeric;
    available_qty numeric;
    used_qty numeric;
    lock_key text;
begin
    if tg_op = 'INSERT' then
        new.created_at := now();
        new.created_by := (select auth.uid());
    else
        new.created_at := old.created_at;
        new.created_by := old.created_by;
    end if;

    select p.role, p.limits, p.full_name
    into profile_role, profile_limits, profile_name
    from public.profiles p
    where p.id = (select auth.uid())
      and p.status = 'ACTIVE';

    if not found then
        raise exception 'An active account is required to save inventory entries.';
    end if;

    new.created_by_name := profile_name;

    if tg_op = 'UPDATE' then
        for lock_key in
            select distinct keys.value
            from (
                values
                    (new.branch_id::text || ':' || upper(btrim(new.product))),
                    (old.branch_id::text || ':' || upper(btrim(old.product)))
            ) as keys(value)
            order by keys.value
        loop
            perform pg_advisory_xact_lock(hashtextextended(lock_key, 0));
        end loop;
    else
        perform pg_advisory_xact_lock(hashtextextended(
            new.branch_id::text || ':' || upper(btrim(new.product)), 0
        ));
    end if;

    if tg_table_name = 'outward_entries' then
        select coalesce(sum(i.qty), 0)
        into available_qty
        from public.inward_entries i
        where i.branch_id = new.branch_id
          and upper(btrim(i.product)) = upper(btrim(new.product));

        if tg_op = 'UPDATE' then
            select coalesce(sum(o.qty), 0)
            into used_qty
            from public.outward_entries o
            where o.branch_id = new.branch_id
              and upper(btrim(o.product)) = upper(btrim(new.product))
              and o.id <> old.id;
        else
            select coalesce(sum(o.qty), 0)
            into used_qty
            from public.outward_entries o
            where o.branch_id = new.branch_id
              and upper(btrim(o.product)) = upper(btrim(new.product));
        end if;

        if used_qty + new.qty > available_qty then
            raise exception 'Outward quantity exceeds available stock.';
        end if;
    else
        if tg_op = 'UPDATE' then
            select coalesce(sum(i.qty), 0)
            into available_qty
            from public.inward_entries i
            where i.branch_id = new.branch_id
              and upper(btrim(i.product)) = upper(btrim(new.product))
              and i.id <> old.id;
        else
            select coalesce(sum(i.qty), 0)
            into available_qty
            from public.inward_entries i
            where i.branch_id = new.branch_id
              and upper(btrim(i.product)) = upper(btrim(new.product));
        end if;

        select coalesce(sum(o.qty), 0)
        into used_qty
        from public.outward_entries o
        where o.branch_id = new.branch_id
          and upper(btrim(o.product)) = upper(btrim(new.product));

        if available_qty + new.qty < used_qty then
            raise exception 'Inward edit would make stock negative.';
        end if;

        if tg_op = 'UPDATE'
           and (
               old.branch_id <> new.branch_id
               or upper(btrim(old.product)) <> upper(btrim(new.product))
           ) then
            select coalesce(sum(i.qty), 0)
            into available_qty
            from public.inward_entries i
            where i.branch_id = old.branch_id
              and upper(btrim(i.product)) = upper(btrim(old.product))
              and i.id <> old.id;

            select coalesce(sum(o.qty), 0)
            into used_qty
            from public.outward_entries o
            where o.branch_id = old.branch_id
              and upper(btrim(o.product)) = upper(btrim(old.product));

            if available_qty < used_qty then
                raise exception 'Inward edit would make stock negative.';
            end if;
        end if;
    end if;

    if profile_role = 'ADMIN' then
        return new;
    end if;

    if profile_role not in ('SUPERVISOR', 'CASHIER') then
        raise exception 'This account cannot save inventory entries.';
    end if;

    max_single := coalesce((profile_limits ->> 'maxSingleRM')::numeric, 500);
    daily_max := coalesce((profile_limits ->> 'dailyMaxRM')::numeric, 1500);
    entry_amount := new.qty * new.rate;

    if entry_amount > max_single then
        raise exception 'Entry exceeds the account single-entry limit.';
    end if;

    perform pg_advisory_xact_lock(
        hashtextextended((select auth.uid())::text || new.entry_date::text, 0)
    );

    if tg_table_name = 'inward_entries' then
        select coalesce(sum(i.qty * i.rate), 0)
        into used_today
        from public.inward_entries i
        where i.created_by = (select auth.uid())
          and i.entry_date = new.entry_date
          and (tg_op <> 'UPDATE' or i.id <> old.id);

        select used_today + coalesce(sum(o.qty * o.rate), 0)
        into used_today
        from public.outward_entries o
        where o.created_by = (select auth.uid())
          and o.entry_date = new.entry_date;
    else
        select coalesce(sum(o.qty * o.rate), 0)
        into used_today
        from public.outward_entries o
        where o.created_by = (select auth.uid())
          and o.entry_date = new.entry_date
          and (tg_op <> 'UPDATE' or o.id <> old.id);

        select used_today + coalesce(sum(i.qty * i.rate), 0)
        into used_today
        from public.inward_entries i
        where i.created_by = (select auth.uid())
          and i.entry_date = new.entry_date;
    end if;

    if used_today + entry_amount > daily_max then
        raise exception 'Entry exceeds the account daily limit.';
    end if;

    return new;
end;
$$;

create trigger enforce_inward_entry_limits
    before insert or update on public.inward_entries
    for each row execute function public.enforce_inventory_entry_limits();

create trigger enforce_outward_entry_limits
    before insert or update on public.outward_entries
    for each row execute function public.enforce_inventory_entry_limits();

create function public.prevent_negative_stock_on_inward_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    available_qty numeric;
    used_qty numeric;
begin
    perform pg_advisory_xact_lock(hashtextextended(
        old.branch_id::text || ':' || upper(btrim(old.product)), 0
    ));

    select coalesce(sum(i.qty), 0)
    into available_qty
    from public.inward_entries i
    where i.branch_id = old.branch_id
      and upper(btrim(i.product)) = upper(btrim(old.product))
      and i.id <> old.id;

    select coalesce(sum(o.qty), 0)
    into used_qty
    from public.outward_entries o
    where o.branch_id = old.branch_id
      and upper(btrim(o.product)) = upper(btrim(old.product));

    if available_qty < used_qty then
        raise exception 'Deleting this inward entry would make stock negative.';
    end if;

    return old;
end;
$$;

create trigger prevent_negative_stock_on_inward_delete
    before delete on public.inward_entries
    for each row execute function public.prevent_negative_stock_on_inward_delete();

alter table public.branches enable row level security;
alter table public.profiles enable row level security;
alter table public.inward_entries enable row level security;
alter table public.outward_entries enable row level security;
alter table public.audit_logs enable row level security;

create policy "active branches are visible"
    on public.branches for select
    to anon, authenticated
    using (status = 'ACTIVE');
create policy "admins read all branches"
    on public.branches for select
    to authenticated
    using ((select public.is_active_admin()));
create policy "admins manage branches"
    on public.branches for all
    to authenticated
    using ((select public.is_active_admin()))
    with check ((select public.is_active_admin()));

create policy "users read own profile and admins read all"
    on public.profiles for select
    to authenticated
    using (id = (select auth.uid()) or (select public.is_active_admin()));
create policy "admins update profiles"
    on public.profiles for update
    to authenticated
    using ((select public.is_active_admin()))
    with check ((select public.is_active_admin()));

create policy "users read accessible inward entries"
    on public.inward_entries for select
    to authenticated
    using ((select public.has_active_branch_access(branch_id)));
create policy "users create own inward entries"
    on public.inward_entries for insert
    to authenticated
    with check (
        created_by = (select auth.uid())
        and (select public.has_active_branch_access(branch_id))
    );
create policy "users update permitted inward entries"
    on public.inward_entries for update
    to authenticated
    using ((select public.can_manage_inventory_entry(branch_id, created_by, created_at)))
    with check ((select public.has_active_branch_access(branch_id)));
create policy "users delete permitted inward entries"
    on public.inward_entries for delete
    to authenticated
    using ((select public.can_manage_inventory_entry(branch_id, created_by, created_at)));

create policy "users read accessible outward entries"
    on public.outward_entries for select
    to authenticated
    using ((select public.has_active_branch_access(branch_id)));
create policy "users create own outward entries"
    on public.outward_entries for insert
    to authenticated
    with check (
        created_by = (select auth.uid())
        and (select public.has_active_branch_access(branch_id))
    );
create policy "users update permitted outward entries"
    on public.outward_entries for update
    to authenticated
    using ((select public.can_manage_inventory_entry(branch_id, created_by, created_at)))
    with check ((select public.has_active_branch_access(branch_id)));
create policy "users delete permitted outward entries"
    on public.outward_entries for delete
    to authenticated
    using ((select public.can_manage_inventory_entry(branch_id, created_by, created_at)));

create policy "users read accessible audit logs"
    on public.audit_logs for select
    to authenticated
    using (
        (select public.is_active_admin())
        or (branch_id is not null and (select public.has_active_branch_access(branch_id)))
    );
create policy "users append own audit logs"
    on public.audit_logs for insert
    to authenticated
    with check (
        actor_id = (select auth.uid())
        and exists (
            select 1
            from public.profiles p
            where p.id = (select auth.uid())
              and p.status = 'ACTIVE'
        )
        and (branch_id is null or (select public.has_active_branch_access(branch_id)))
    );

create function public.enforce_audit_log_actor()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
    new.actor_id := (select auth.uid());
    if new.actor_id is null then
        raise exception 'An authenticated user is required to append audit logs.';
    end if;
    select p.full_name
    into new.actor_name
    from public.profiles p
    where p.id = new.actor_id;
    new.created_at := now();
    return new;
end;
$$;

create trigger enforce_audit_log_actor
    before insert on public.audit_logs
    for each row execute function public.enforce_audit_log_actor();

revoke all on function public.is_active_admin() from public;
revoke all on function public.has_active_branch_access(uuid) from public;
revoke all on function public.can_manage_inventory_entry(uuid, uuid, timestamptz) from public;
revoke all on function public.create_pending_profile() from public;
revoke all on function public.enforce_inventory_entry_limits() from public;
revoke all on function public.prevent_negative_stock_on_inward_delete() from public;
revoke all on function public.enforce_audit_log_actor() from public;
grant execute on function public.is_active_admin() to authenticated;
grant execute on function public.has_active_branch_access(uuid) to authenticated;
grant execute on function public.can_manage_inventory_entry(uuid, uuid, timestamptz) to authenticated;

grant usage on schema public to anon, authenticated;
grant select (id, code, name) on public.branches to anon;
grant select, insert, update, delete on public.branches to authenticated;
grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.inward_entries to authenticated;
grant select, insert, update, delete on public.outward_entries to authenticated;
grant select, insert on public.audit_logs to authenticated;
