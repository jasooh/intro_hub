-- Fixes from review of 20261213000000_settle_cover_credit.sql:
--   1. Settling must stop once the session is over -- the deposit-release and
--      lesson-wait refund steps run then too, and the blanket refund_owed
--      recompute at the end of _settle_cover_credit was clobbering them.
--      Scoped to the same window set_covered_signups already uses (scheduled,
--      not yet started), so this is also when it can ever matter: nothing
--      after this migration creates fresh credit on a confirmed row before a
--      session starts except set_brought_by, which is itself time-gated.
--   2. A credit split must chain split_from back to the root payment, not to
--      whatever payment row happened to be its immediate source -- otherwise
--      a credit drawn from an earlier split (itself not a root) escapes
--      _reverse_payment, which only reverses *direct* children of the
--      payment being cancelled.
--   3. Drawing one friend's share from more than one of the payer's payment
--      rows was calling _apply_payment once per source instead of once per
--      friend, so a friend who needed two splits got the same confirmation
--      or partial-payment email twice.
create or replace function public._settle_cover_credit(p_payer_id uuid) returns jsonb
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
  if not exists (
    select 1 from public.sessions where id = payer.session_id and status = 'scheduled' and now() < starts_at
  ) then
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
    v_split_id := null;

    for src in
      select * from public.payments
       where registration_id = payer.id and reversed_at is null and amount_cents > 0
       order by created_at, id
       for update
    loop
      exit when v_share <= 0;
      v_take := least(v_share, src.amount_cents);
      insert into public.payments (sender_name, amount_cents, memo, received_at, split_from, registration_id, matched_by, matched_at)
      values (src.sender_name, v_take, src.memo, src.received_at, coalesce(src.split_from, src.id), f.id, 'friend_credit', now())
      returning id into v_split_id;
      update public.payments set amount_cents = amount_cents - v_take where id = src.id;
      v_share := v_share - v_take;
      v_credit := v_credit - v_take;
    end loop;

    if v_split_id is not null then
      v_events := v_events || coalesce(public._apply_payment(v_split_id, f.id, 'friend_credit', true), '[]'::jsonb);
    end if;
  end loop;

  select * into payer from public.registrations where id = p_payer_id;
  update public.registrations set refund_owed = (payer.paid_cents > payer.amount_cents) where id = payer.id;
  return v_events;
end $$;
revoke execute on function public._settle_cover_credit(uuid) from public, anon, authenticated;
