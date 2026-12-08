---
title: "Pay-for-Friends only moves new incoming e-Transfers, never an already-banked overpayment credit"
author: Justin
date: 2026-12-07
branch: main
cost: { minutes: 7, tokens: 191644 }
id: l-2bef8170
scope: repo
status: active
src: agent
touches:
  - supabase/migrations/20261028000000_bring_a_friend_and_deposits.sql
  - supabase/migrations/20261203000000_pay_for_friends.sql
  - supabase/migrations/20261203000001_pay_for_friends_fixes.sql
  - src/app/actions.ts
---

## Decided
"Pay for Friends" (set_covered_signups / covered_by) and the Bring-a-Friend
discount are two separate systems that don't talk to each other. A payer who
gets the Bring-a-Friend discount applied AFTER they already paid full price
ends up confirmed with paid_cents > amount_cents (refund_owed = true). If that
same payer then covers a friend's pending sign-up via covered_by, nothing
connects the two: the friend still owes their full amount until a NEW
Interac e-Transfer comes in and ingest_apply_group_payment splits it. The
payer's existing credit just sits there as a refund-owed row forever (or
until a host manually resolves it).

## Tried and ruled out
N/A — this was investigation/design for a not-yet-built feature: moving a
payer's banked overpayment credit onto a covered friend's balance instead of
refunding it, by splitting the payer's existing payment row(s) the same way
ingest_apply_group_payment splits a real incoming payment (split_from).

## Watch out
On prod right now (not yet fixed): registration 1af905a1-1909-4d7a-b528-8a6908f62f44
(Catherine T., session 1db19bd1-07f0-4e64-86bd-ec1306b40a7e, Dec 13) is
confirmed, paid 1500, owes 750 (refund_owed=true, friend_discount=true), and
is already set as covered_by for registration 62dcf9bc-33e6-4e23-b589-3bfc51a2f1ab
(Justin A., pending_payment, owes exactly 750). The covered_by link exists but
does nothing yet — any fix needs to settle this pair specifically, and any
general fix should also run as a sweep (e.g. in run_tick) so it catches
covered_by links that were set before the fix shipped, not just new ones.

In the code: `_reprice` (supabase/migrations/20261028000000_bring_a_friend_and_deposits.sql)
sets refund_owed on confirmed registrations when the discount drops the price
below what's already paid. `set_covered_signups` / `ingest_apply_group_payment`
(supabase/migrations/20261203000000_pay_for_friends.sql) only handle brand-new
incoming payments via payments.split_from. paid_cents is a trigger-maintained
sum of public.payments rows (_sync_paid_cents, fires on insert/delete/update of
registration_id, amount_cents, reversed_at) — so moving credit means literally
re-pointing/splitting a payment row, not just flipping a flag.
