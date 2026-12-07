-- A payer who's confirmed and overpaid (the Bring a Friend discount dropped
-- their price after they'd already paid in full) has that money owed back as
-- a refund (Refunds -> Overpaid). If they're covering a friend's still-unpaid
-- sign-up (Pay for Friends), move the credit onto the friend instead of
-- refunding it: split it off the payer's own payment row(s), the same way a
-- real incoming e-Transfer gets split (payments.split_from), so paid_cents,
-- refunds and CSV exports keep working. Runs the moment a friend is picked,
-- and swept every tick so credit that shows up later (or a covered_by link
-- set before this shipped) gets caught without a host doing anything.

alter table public.payments drop constraint payments_matched_by_check;
alter table public.payments add constraint payments_matched_by_check
  check (matched_by in ('ref', 'name_amount', 'admin', 'friend_credit'));

create function public._settle_cover_credit(p_payer_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  payer public.registrations;
  f public.registrations;
  src public.payments;
  v_credit int;
  v_share int;
  v_take int;
  v_split_id uuid;
  v_events jsonb := '[]';
begin
  select * into payer from public.registrations where id = p_payer_id for update;
  if not found or payer.status <> 'confirmed' then
    return '[]'::jsonb;
  end if;
  v_credit := payer.paid_cents - payer.amount_cents;
  if v_credit <= 0 then
    return '[]'::jsonb;
  end if;

  for f in
    select * from public.registrations
     where covered_by = payer.id and status = 'pending_payment'
     order by created_at, id
     for update
  loop
    exit when v_credit <= 0;
    v_share := least(v_credit, greatest(f.amount_cents - f.paid_cents, 0));
    continue when v_share = 0;

    for src in
      select * from public.payments
       where registration_id = payer.id and reversed_at is null and amount_cents > 0
       order by created_at, id
       for update
    loop
      exit when v_share <= 0;
      v_take := least(v_share, src.amount_cents);
      insert into public.payments (sender_name, amount_cents, memo, received_at, split_from, registration_id, matched_by, matched_at)
      values (src.sender_name, v_take, src.memo, src.received_at, src.id, f.id, 'friend_credit', now())
      returning id into v_split_id;
      update public.payments set amount_cents = amount_cents - v_take where id = src.id;
      v_events := v_events || coalesce(public._apply_payment(v_split_id, f.id, 'friend_credit', true), '[]'::jsonb);
      v_share := v_share - v_take;
      v_credit := v_credit - v_take;
    end loop;
  end loop;

  select * into payer from public.registrations where id = p_payer_id;
  update public.registrations set refund_owed = (payer.paid_cents > payer.amount_cents) where id = payer.id;
  return v_events;
end $$;
revoke execute on function public._settle_cover_credit(uuid) from public, anon, authenticated;

-- set_covered_signups now returns the events settling might produce (was void).
drop function public.set_covered_signups(uuid, uuid[]);
create function public.set_covered_signups(p_registration_id uuid, p_targets uuid[]) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.registrations;
  s public.sessions;
  v_targets uuid[];
begin
  select * into r from public.registrations where id = p_registration_id;
  if not found then
    raise exception 'registration_not_found';
  end if;
  if r.profile_id is distinct from auth.uid() then
    raise exception 'forbidden';
  end if;

  select * into s from public.sessions where id = r.session_id for update;
  select * into r from public.registrations where id = p_registration_id for update;
  if s.status <> 'scheduled' then
    raise exception 'session_unavailable';
  end if;
  if now() >= s.starts_at then
    raise exception 'session_started';
  end if;
  if r.status not in ('pending_payment', 'confirmed') or r.covered_by is not null then
    raise exception 'cover_unavailable';
  end if;

  v_targets := array(select distinct t from unnest(coalesce(p_targets, '{}'::uuid[])) as t);
  if cardinality(v_targets) > 5 then
    raise exception 'too_many_friends';
  end if;
  if p_registration_id = any (v_targets) or exists (
    select 1 from unnest(v_targets) as t(id)
     where not exists (
       select 1 from public.registrations x
        where x.id = t.id
          and x.session_id = r.session_id
          and x.status = 'pending_payment'
          and (x.covered_by is null or x.covered_by = p_registration_id)
          and not exists (select 1 from public.registrations y where y.covered_by = x.id)
     )
  ) then
    raise exception 'cover_unavailable';
  end if;

  update public.registrations
     set covered_by = null
   where covered_by = p_registration_id and status = 'pending_payment' and not (id = any (v_targets));
  update public.registrations
     set covered_by = p_registration_id, covered_seen = false
   where id = any (v_targets) and covered_by is null;

  return public._settle_cover_credit(p_registration_id);
end $$;
revoke execute on function public.set_covered_signups(uuid, uuid[]) from public, anon;
grant execute on function public.set_covered_signups(uuid, uuid[]) to authenticated;

-- run_tick: covered friends settle instantly once their payer has credit
-- sitting around (a Bring a Friend discount applied after they'd already
-- paid). Patched in place, like the lesson-wait step in
-- 20261211000000_lesson_wait_partial_grant.sql -- the repo's literal
-- run_tick source drifts from what's actually live, so this grafts onto
-- the function as it currently stands rather than overwriting it whole.
do $$
declare
  v_def text := pg_get_functiondef('public.run_tick()'::regprocedure);
  v_find_anchor text := '  delete from public.host_activity';
  v_new text;
begin
  if (length(v_def) - length(replace(v_def, v_find_anchor, ''))) / length(v_find_anchor) <> 1 then
    raise exception 'run_tick: clean-up anchor not found exactly once';
  end if;

  v_new := replace(v_def, v_find_anchor,
  '  for v_sid in
    select distinct cov.session_id
      from public.registrations cov
      join public.registrations payer on payer.id = cov.covered_by
     where cov.status = ''pending_payment'' and cov.covered_by is not null
       and payer.status = ''confirmed'' and payer.paid_cents > payer.amount_cents
  loop
    perform 1 from public.sessions where id = v_sid for update;
    for r in
      select distinct covered_by as payer_id from public.registrations
       where session_id = v_sid and status = ''pending_payment'' and covered_by is not null
    loop
      v_events := v_events || public._settle_cover_credit(r.payer_id);
    end loop;
  end loop;

' || v_find_anchor);

  execute v_new;
end $$;
