---
title: "A plpgsql variable name that collides with a SQL table alias silently shadows it, and run_tick's repo source drifts from what's live"
author: Justin
date: 2026-12-07
branch: dev
cost: { minutes: 22, tokens: 211818 }
id: l-c5367c0e
scope: repo
status: active
src: agent
touches:
  - docs/superpowers/plans/2026-12-07-cover-credit-settlement.md
  - ".superpowers/sdd/2026-12-07-cover-credit-settlement/progress.md"
  - tests/pay-for-friends.test.ts
  - supabase/migrations/20261213000000_settle_cover_credit.sql
  - src/app/actions.ts
  - supabase/README.md
  - supabase/migrations/20261211000000_lesson_wait_partial_grant.sql
  - tests/signup-options.test.ts
  - tests/pay-for-friends-ui.test.tsx
---

## Decided
Two unrelated bugs surfaced while adding a run_tick step, both root-caused and fixed (not worked around):

1. A plpgsql FOR-loop query used `registrations r` as a table alias inside a
   function that also has a `declare r record;` variable. Postgres resolves
   `r.covered_by` in that query against the plpgsql VARIABLE `r`, not the SQL
   alias, because local variable names shadow table aliases of the same name
   inside plpgsql's embedded SQL. This throws "record r has no field X" at
   runtime (only when that record happens not to have the field), not at
   parse time, so it can slip past unless you test the exact path. Fix: never
   reuse a plpgsql variable's name as a SQL alias in the same function; this
   codebase's run_tick already has a loop variable named `r`, so any alias
   added inside run_tick must avoid that letter.

2. supabase/README.md's function-location table (built by
   `npm run db:functions`) tracks the latest literal `create or replace
   function ...` for a given name. That is NOT always the function's true
   live source: `supabase/migrations/20261211000000_lesson_wait_partial_grant.sql`
   grafts extra steps onto run_tick at migration time via
   `pg_get_functiondef('public.run_tick()'::regprocedure)` + `replace` +
   `execute`, rather than a literal `create or replace`. So README still
   points `run_tick` at `20261113000000_stats.sql` (the last literal
   definition) even though the live function already contains the
   lesson-wait patch. Copying "the latest version" from the file README
   points at and hand-editing it, then `create or replace`-ing the whole
   body, silently reverts any such live-only patch.

## Tried and ruled out
Hand-copying run_tick's body from stats.sql (the plan's original approach)
and editing it directly: looked correct and all pay-for-friends tests passed,
but running the FULL suite (not just the touched test file) caught 3
regressions in tests/signup-options.test.ts — the lesson-wait/instructional
refund logic from the dynamic patch had been wiped out. Switched to grafting
the new step onto the function with the same pg_get_functiondef/replace/execute
technique, anchored on a stable CODE line (not a comment — that migration's
own comment notes live-DB comments aren't reliable) so it layers on top of
whatever the live function currently is, regardless of what's literally
written in any one migration file.

## Watch out
In the code: if you need to change run_tick again, check
`grep -n "run_tick" supabase/migrations/*.sql` for ANY migration that
dynamically patches it (not just ones that `create or replace` it by name) —
`pg_get_functiondef` is the tell. Anchor new patches on a stable code
substring, never a comment. Also: before trusting any entry in
supabase/README.md as "the current source," check whether a later migration
patches that function in place instead of replacing it outright.
