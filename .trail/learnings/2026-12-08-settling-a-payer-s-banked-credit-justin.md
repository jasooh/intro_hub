---
title: "Settling a payer's banked credit onto a covered friend must stop once the session starts, and must chain split_from to the real root payment"
author: Justin
date: 2026-12-08
branch: dev
cost: { minutes: 20, tokens: 158990 }
id: l-38592c99
scope: repo
status: active
src: agent
touches:
  - src/app/admin/payments/payment-row.tsx
  - "src/app/admin/sessions/[id]/page.tsx"
  - src/lib/payments.ts
  - src/lib/types.ts
  - supabase/.temp/cli-latest
  - supabase/README.md
  - supabase/migrations/20261213000001_cover_credit_fixes.sql
  - tests/pay-for-friends.test.ts
  - tests/payments.test.ts
  - docs/superpowers/plans/2026-12-07-cover-credit-settlement.md
---

## Decided
_settle_cover_credit (moves a confirmed, overpaid player's leftover Bring-a-
Friend credit onto a friend they're covering, instead of refunding it) only
ever runs while its session is still scheduled and hasn't started yet --
same precondition set_covered_signups already enforces. Without that guard,
a credit that appears post-session (e.g. a host assigns a late/duplicate
e-Transfer to an already-confirmed row via admin_assign_payment) gets swept
onto a covered friend and the function's blanket "refund_owed = paid >
amount" recompute silently overwrites an unrelated refund flag that run_tick
set for a different reason (deposit release, lesson-wait refund) earlier in
the same tick.

Also: when the credit itself is drawn from a payment that is already a
split (its own split_from is not null -- it was itself someone else's
covered-friend money), the new split must chain to `coalesce(src.split_from,
src.id)`, not `src.id`. _reverse_payment only reverses *direct* children of
the payment being cancelled, so chaining to an intermediate split instead of
the true root payment makes that money unreachable if the original
e-Transfer is ever cancelled.

And: when one friend's share is drawn from more than one of the payer's
payment rows, call _apply_payment once per friend (after all of that
friend's splits are inserted), not once per source row -- otherwise the
friend gets duplicate confirmation/partial-payment emails for the same
settlement.

## Tried and ruled out
A test reproducing "late duplicate payment after session end" via
`ingest_apply_payment`: that function hardcodes p_require_pending=true in
_apply_payment, which no-ops (doesn't even link the payment) once the
registration is already confirmed -- it can't create post-confirmation
credit at all. The real path a host uses to assign a stray e-Transfer to an
already-confirmed sign-up is `admin_assign_payment` (p_require_pending=false).

## Watch out
In the code: set_brought_by (supabase/migrations/20261101000000_signup_options.sql,
NOT the older copy in 20261028000000_bring_a_friend_and_deposits.sql) also
requires the buddy/regular to NOT be a first-timer themselves
(`_is_first_timer(b.profile_id)` must be false) -- a test helper that
creates a "regular" via plain createUser() needs `attended_before = true`
set explicitly, or set_brought_by raises buddy_unavailable with no other
obvious cause.
