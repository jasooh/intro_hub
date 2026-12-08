import { beforeEach, describe, expect, it } from "vitest";
import { asService, asUser, createDb, createSession, createUser, type Db, type Event } from "./db-harness";

// Paying for friends (supabase/migrations/20261203000000_pay_for_friends.sql).
let db: Db;

beforeEach(async () => {
  db = await createDb();
});

/** Signs a player up and returns their sign-up id. */
async function signUp(player: string, sid: string) {
  await asUser(db, player, `select public.register_for_session($1, 'full')`, [sid]);
  return (
    await db.query<{ id: string }>(`select id from public.registrations where session_id = $1 and profile_id = $2`, [sid, player])
  ).rows[0].id;
}

type RegRow = { status: string; paid_cents: number; covered_by: string | null; covered_seen: boolean; refund_owed: boolean };
const reg = async (id: string) =>
  (
    await db.query<RegRow>(
      `select status, paid_cents, covered_by, covered_seen, refund_owed from public.registrations where id = $1`,
      [id],
    )
  ).rows[0];

const cover = (player: string, payerReg: string, targets: string[]) =>
  asUser(db, player, `select public.set_covered_signups($1, $2::uuid[])`, [payerReg, targets]);

/** Payer A and friends B, C in one $10 session. */
async function group() {
  const sid = await createSession(db);
  const a = await createUser(db, "Alex");
  const b = await createUser(db, "Blake");
  const c = await createUser(db, "Casey");
  return { sid, a, b, c, regA: await signUp(a, sid), regB: await signUp(b, sid), regC: await signUp(c, sid) };
}

describe("covering friends", () => {
  it("sets and clears the list", async () => {
    const { a, regA, regB } = await group();
    await cover(a, regA, [regB]);
    expect(await reg(regB)).toMatchObject({ covered_by: regA, covered_seen: false });
    await cover(a, regA, []);
    expect((await reg(regB)).covered_by).toBeNull();
  });

  it("rejects bad targets", async () => {
    const { sid, a, c, regA, regB, regC } = await group();
    const otherSid = await createSession(db);
    const d = await createUser(db, "Dana");
    const regD = await signUp(d, otherSid);
    await expect(cover(a, regA, [regD])).rejects.toThrow(/cover_unavailable/);
    await expect(cover(a, regA, [regA])).rejects.toThrow(/cover_unavailable/);
    await db.query(`update public.registrations set status = 'waitlisted' where id = $1`, [regB]);
    await expect(cover(a, regA, [regB])).rejects.toThrow(/cover_unavailable/);
    await db.query(`update public.registrations set status = 'pending_payment' where id = $1`, [regB]);
    await cover(c, regC, [regB]);
    await expect(cover(a, regA, [regB])).rejects.toThrow(/cover_unavailable/);
    const many: string[] = [];
    for (let i = 0; i < 6; i++) many.push(await signUp(await createUser(db, `Friend ${i}`), sid));
    await expect(cover(a, regA, many)).rejects.toThrow(/too_many_friends/);
  });

  it("rejects a payer who can't pay", async () => {
    const { sid, a, b, c, regA, regB, regC } = await group();
    await cover(c, regC, [regA]);
    await expect(cover(a, regA, [regB])).rejects.toThrow(/cover_unavailable/); // no chains
    await cover(c, regC, []);
    await db.query(`update public.registrations set status = 'waitlisted' where id = $1`, [regA]);
    await expect(cover(a, regA, [regB])).rejects.toThrow(/cover_unavailable/);
    await db.query(`update public.registrations set status = 'expired' where id = $1`, [regA]);
    await expect(cover(a, regA, [regB])).rejects.toThrow(/cover_unavailable/);
    // A payer covering others can't be covered in turn.
    await cover(b, regB, [regC]);
    await expect(cover(a, regA, [regB])).rejects.toThrow(/cover_unavailable/);
    await db.query(`update public.registrations set status = 'pending_payment' where id = $1`, [regA]);
    await db.query(`update public.sessions set starts_at = now() - interval '1 hour' where id = $1`, [sid]);
    await expect(cover(a, regA, [])).rejects.toThrow(/session_started/);
  });

  it("only the owner sets it", async () => {
    const { b, regA, regB } = await group();
    await expect(cover(b, regA, [regB])).rejects.toThrow(/forbidden/);
  });

  it("players can't write the columns directly", async () => {
    const { a, b, regA, regB } = await group();
    await cover(a, regA, [regB]);
    await asUser(db, b, `update public.registrations set covered_by = null, covered_seen = true where id = $1`, [regB]).catch(
      () => null,
    );
    expect(await reg(regB)).toMatchObject({ covered_by: regA, covered_seen: false });
  });

  it("lists unpaid sign-ups others can pay for", async () => {
    const { sid, a, regB, regC } = await group();
    await db.query(`update public.registrations set status = 'confirmed' where id = $1`, [regC]);
    const rows = (
      await asUser<{ registration_id: string; display_name: string; owed_cents: number }>(
        db,
        a,
        `select * from public.payable_signups($1)`,
        [sid],
      )
    ).rows;
    expect(rows).toEqual([expect.objectContaining({ registration_id: regB, owed_cents: 1000 })]);
    const stranger = await createUser(db, "Stranger");
    expect((await asUser(db, stranger, `select * from public.payable_signups($1)`, [sid])).rows).toHaveLength(0);
  });

  it("the friend can decline and dismiss it", async () => {
    const { a, b, regA, regB, regC } = await group();
    await cover(a, regA, [regB, regC]);
    await asUser(db, b, `select public.acknowledge_cover($1)`, [regB]);
    expect((await reg(regB)).covered_seen).toBe(true);
    await asUser(db, b, `select public.decline_cover($1)`, [regB]);
    expect((await reg(regB)).covered_by).toBeNull();
    await expect(asUser(db, a, `select public.decline_cover($1)`, [regC])).rejects.toThrow(/forbidden/);
    await expect(asUser(db, a, `select public.acknowledge_cover($1)`, [regC])).rejects.toThrow(/forbidden/);
  });

  it("the payer cancelling un-covers their friends", async () => {
    const { a, regA, regB } = await group();
    await cover(a, regA, [regB]);
    await asUser(db, a, `select public.cancel_registration($1)`, [regA]);
    expect((await reg(regB)).covered_by).toBeNull();
  });

  it("the payer's hold running out un-covers their friends", async () => {
    const { a, regA, regB } = await group();
    await cover(a, regA, [regB]);
    await db.query(`update public.registrations set hold_expires_at = now() - interval '1 minute' where id = $1`, [regA]);
    await asService(db, `select public.run_tick()`);
    expect((await reg(regA)).status).toBe("expired");
    expect((await reg(regB)).covered_by).toBeNull();
  });
});

describe("group payments", () => {
  /** A Gmail e-Transfer of `cents`, applied as a group payment for `payerReg`. */
  async function payGroup(payerReg: string, cents: number, reference = "REF-1") {
    const p = await db.query<{ id: string }>(
      `insert into public.payments (gmail_message_id, sender_name, amount_cents, received_at, raw)
       values (gen_random_uuid()::text, 'ALEX TEST', $1, now(), jsonb_build_object('reference', $2::text)) returning id`,
      [cents, reference],
    );
    const res = await asService<{ events: Event[] }>(
      db,
      `select public.ingest_apply_group_payment($1, $2, 'ref') as events`,
      [p.rows[0].id, payerReg],
    );
    return { paymentId: p.rows[0].id, events: res.rows[0].events };
  }
  const splits = async (paymentId: string) =>
    (
      await db.query<{ registration_id: string; amount_cents: number }>(
        `select registration_id, amount_cents from public.payments where split_from = $1 order by amount_cents`,
        [paymentId],
      )
    ).rows;
  const amountOf = async (paymentId: string) =>
    (await db.query<{ amount_cents: number }>(`select amount_cents from public.payments where id = $1`, [paymentId])).rows[0]
      .amount_cents;
  async function cancelTransfer(cents: number, reference: string | null, sender: string | null = null) {
    const c = await db.query<{ id: string }>(
      `insert into public.payment_cancellations (gmail_message_id, sender_name, amount_cents, reference, sent_on, received_at)
       values (gen_random_uuid()::text, $3, $1, $2, (now() at time zone 'America/Toronto')::date, now()) returning id`,
      [cents, reference, sender],
    );
    await asService(db, `select public.ingest_reverse_payment($1, 'America/Toronto')`, [c.rows[0].id]);
  }

  it("confirms everyone it covers", async () => {
    const { a, regA, regB } = await group();
    await cover(a, regA, [regB]);
    const { paymentId, events } = await payGroup(regA, 2000);
    expect(await reg(regA)).toMatchObject({ status: "confirmed", paid_cents: 1000 });
    expect(await reg(regB)).toMatchObject({ status: "confirmed", paid_cents: 1000, covered_by: regA });
    expect(await splits(paymentId)).toEqual([{ registration_id: regB, amount_cents: 1000 }]);
    expect(await amountOf(paymentId)).toBe(1000);
    expect(events.filter((e) => e.event === "confirmed").map((e) => e.registration_id).sort()).toEqual([regA, regB].sort());
  });

  it("fills the payer first on a short payment", async () => {
    const { a, regA, regB, regC } = await group();
    await cover(a, regA, [regB, regC]);
    const { events } = await payGroup(regA, 1500);
    expect((await reg(regA)).status).toBe("confirmed");
    expect(await reg(regB)).toMatchObject({ status: "pending_payment", paid_cents: 500 });
    expect(await reg(regC)).toMatchObject({ status: "pending_payment", paid_cents: 0 });
    expect(events).toContainEqual(expect.objectContaining({ event: "partial_payment", registration_id: regB }));
  });

  it("covers only the payer when that's all that was sent", async () => {
    const { a, regA, regB } = await group();
    await cover(a, regA, [regB]);
    const { paymentId } = await payGroup(regA, 1000);
    expect((await reg(regA)).status).toBe("confirmed");
    expect((await reg(regB)).status).toBe("pending_payment");
    expect(await splits(paymentId)).toEqual([]);
  });

  it("works when the payer has already paid", async () => {
    const { a, regA, regB } = await group();
    await payGroup(regA, 1000);
    await cover(a, regA, [regB]);
    await payGroup(regA, 1000, "REF-2");
    expect(await reg(regA)).toMatchObject({ status: "confirmed", paid_cents: 1000, refund_owed: false });
    expect((await reg(regB)).status).toBe("confirmed");
  });

  it("skips a friend who paid, cancelled or expired, and owes the rest back", async () => {
    const { a, regA, regB, regC } = await group();
    await cover(a, regA, [regB, regC]);
    await payGroup(regB, 1000, "REF-B"); // B paid for themselves
    await db.query(`update public.registrations set status = 'expired' where id = $1`, [regC]);
    await payGroup(regA, 3000);
    expect(await reg(regA)).toMatchObject({ status: "confirmed", paid_cents: 3000, refund_owed: true });
    expect((await reg(regB)).paid_cents).toBe(1000);
  });

  it("a cancelled group transfer takes back every share", async () => {
    const { a, regA, regB } = await group();
    await cover(a, regA, [regB]);
    const { paymentId } = await payGroup(regA, 2000);
    await cancelTransfer(2000, "REF-1");
    const rows = (
      await db.query<{ reversed: boolean }>(
        `select reversed_at is not null as reversed from public.payments where id = $1 or split_from = $1`,
        [paymentId],
      )
    ).rows;
    expect(rows).toEqual([{ reversed: true }, { reversed: true }]);
    expect((await reg(regA)).status).toBe("pending_payment");
    expect((await reg(regB)).status).toBe("pending_payment");
  });

  it("a cancelled group transfer past the payer's time to pay un-covers the friends", async () => {
    const { a, regA, regB } = await group();
    await cover(a, regA, [regB]);
    await payGroup(regA, 2000);
    // The payer's time to pay (12 hours from signing up) has passed; the friend's hasn't.
    await db.query(`update public.registrations set created_at = now() - interval '13 hours' where id = $1`, [regA]);
    await db.query(`update public.host_activity set created_at = now() - interval '13 hours' where registration_id = $1`, [regA]);
    await cancelTransfer(2000, "REF-1");
    expect((await reg(regA)).status).toBe("expired");
    expect(await reg(regB)).toMatchObject({ status: "pending_payment", covered_by: null });
  });

  it("a friend who pays for themselves is no longer covered", async () => {
    const { a, regA, regB, regC } = await group();
    await cover(a, regA, [regB, regC]);
    await payGroup(regB, 1000, "REF-B");
    expect(await reg(regB)).toMatchObject({ status: "confirmed", covered_by: null });
    const host = await createUser(db, "Host", { admin: true });
    await asUser(db, host, `select public.admin_mark_paid($1)`, [regC]);
    expect(await reg(regC)).toMatchObject({ status: "confirmed", covered_by: null });
  });

  it("a friend paid through the payer's transfer keeps the link", async () => {
    const { a, regA, regB } = await group();
    await cover(a, regA, [regB]);
    await payGroup(regA, 2000);
    expect(await reg(regB)).toMatchObject({ status: "confirmed", covered_by: regA });
  });

  it("a cancellation without a reference matches the full amount", async () => {
    const { a, regA, regB } = await group();
    await cover(a, regA, [regB]);
    const { paymentId } = await payGroup(regA, 2000);
    await cancelTransfer(2000, null, "ALEX TEST");
    expect((await reg(regA)).paid_cents).toBe(0);
    expect((await reg(regB)).paid_cents).toBe(0);
    const c = await db.query<{ payment_id: string }>(`select payment_id from public.payment_cancellations`);
    expect(c.rows[0].payment_id).toBe(paymentId);
  });
});

describe("with Bring a Friend", () => {
  type Priced = { status: string; amount_cents: number; paid_cents: number; refund_owed: boolean; friend_discount: boolean };
  const priced = async (id: string) =>
    (
      await db.query<Priced>(
        `select status::text, amount_cents, paid_cents, refund_owed, friend_discount from public.registrations where id = $1`,
        [id],
      )
    ).rows[0];
  const bring = (friend: string, friendReg: string, regularReg: string) =>
    asUser(db, friend, `select public.set_brought_by($1, $2)`, [friendReg, regularReg]);
  async function payGroup(payerReg: string, cents: number) {
    const p = await db.query<{ id: string }>(
      `insert into public.payments (gmail_message_id, sender_name, amount_cents) values (gen_random_uuid()::text, 'A', $1) returning id`,
      [cents],
    );
    await asService(db, `select public.ingest_apply_group_payment($1, $2, 'ref')`, [p.rows[0].id, payerReg]);
  }
  /** A regular (A) and a first-timer (B) in a $15 session. */
  async function regularAndFirstTimer() {
    const sid = await createSession(db, { priceCents: 1500 });
    const a = await createUser(db, "Regular A");
    await db.query(`update public.profiles set attended_before = true where id = $1`, [a]);
    const b = await createUser(db, "Friend B");
    return { sid, a, b, ra: await signUp(a, sid), rb: await signUp(b, sid) };
  }
  const half = { status: "confirmed", amount_cents: 750, paid_cents: 750, refund_owed: false, friend_discount: true };

  it("one $15 transfer pays both half prices", async () => {
    const { sid, a, b, ra, rb } = await regularAndFirstTimer();
    await bring(b, rb, ra);
    await cover(a, ra, [rb]);
    const picker = await asUser<{ owed_cents: number }>(db, a, `select owed_cents from public.payable_signups($1)`, [sid]);
    expect(picker.rows).toEqual([{ owed_cents: 750 }]);
    await payGroup(ra, 1500);
    expect(await priced(ra)).toMatchObject(half);
    expect(await priced(rb)).toMatchObject(half);
  });

  it("follows the half price when the friend links after being covered", async () => {
    const { a, b, ra, rb } = await regularAndFirstTimer();
    await cover(a, ra, [rb]);
    await bring(b, rb, ra);
    await payGroup(ra, 1500);
    expect(await priced(ra)).toMatchObject(half);
    expect(await priced(rb)).toMatchObject(half);
  });

  it("owes the difference back on both sign-ups when they link after paying full price", async () => {
    const { a, b, ra, rb } = await regularAndFirstTimer();
    await cover(a, ra, [rb]);
    await payGroup(ra, 3000);
    await bring(b, rb, ra);
    expect(await priced(ra)).toMatchObject({ amount_cents: 750, paid_cents: 1500, refund_owed: true });
    // The friend's share came from A, so the refunds page sends it to A (refundPayee).
    expect(await reg(rb)).toMatchObject({ paid_cents: 1500, refund_owed: true, covered_by: ra });
  });

  it("keeps the regular at half price when the friend cancels after both paid", async () => {
    const { a, b, ra, rb } = await regularAndFirstTimer();
    await bring(b, rb, ra);
    await cover(a, ra, [rb]);
    await payGroup(ra, 1500);
    await asUser(db, b, `select public.cancel_registration($1)`, [rb]);
    expect(await priced(ra)).toMatchObject(half);
    expect(await reg(rb)).toMatchObject({ status: "cancelled", paid_cents: 750, refund_owed: true, covered_by: ra });
  });

  it("moves the regular's banked credit onto a friend they're covering, instead of refunding it", async () => {
    const { sid, a, b, ra, rb } = await regularAndFirstTimer();
    await payGroup(ra, 1500);
    await bring(b, rb, ra);
    expect(await priced(ra)).toMatchObject({ amount_cents: 750, paid_cents: 1500, refund_owed: true });

    const c = await createUser(db, "Casey");
    const rc = await signUp(c, sid); // owes the full 1500, no discount
    await cover(a, ra, [rc]);

    expect(await priced(ra)).toMatchObject({ amount_cents: 750, paid_cents: 750, refund_owed: false });
    expect(await reg(rc)).toMatchObject({ status: "pending_payment", paid_cents: 750, covered_by: ra });
  });

  it("confirms a friend outright when the credit exactly covers what they owe", async () => {
    const { sid, a, b, ra, rb } = await regularAndFirstTimer();
    await payGroup(ra, 1500);
    await bring(b, rb, ra);

    const c = await createUser(db, "Casey");
    const rc = await signUp(c, sid);
    await db.query(`update public.registrations set amount_cents = 750 where id = $1`, [rc]);
    await cover(a, ra, [rc]);

    expect(await priced(ra)).toMatchObject({ amount_cents: 750, paid_cents: 750, refund_owed: false });
    expect(await reg(rc)).toMatchObject({ status: "confirmed", paid_cents: 750, covered_by: ra });
  });

  it("the tick settles credit that shows up after the friend was already covered", async () => {
    const { sid, a, b, ra, rb } = await regularAndFirstTimer();
    const c = await createUser(db, "Casey");
    const rc = await signUp(c, sid);
    await cover(a, ra, [rc]); // no credit yet, nothing to settle
    await payGroup(ra, 1500);
    await bring(b, rb, ra); // now overpaid, but nobody re-ran the picker
    expect((await reg(rc)).paid_cents).toBe(0);

    await asService(db, `select public.run_tick()`);

    expect(await priced(ra)).toMatchObject({ amount_cents: 750, paid_cents: 750, refund_owed: false });
    expect((await reg(rc)).paid_cents).toBe(750);
  });

  it("splits credit across more than one friend, first-covered first", async () => {
    const { sid, a, b, ra, rb } = await regularAndFirstTimer();
    await payGroup(ra, 1500);
    await bring(b, rb, ra); // A: 750 credit

    const c = await createUser(db, "Casey");
    const rc = await signUp(c, sid); // owes 1500
    const d = await createUser(db, "Dana");
    const rd = await signUp(d, sid); // owes 1500
    await cover(a, ra, [rc, rd]);

    expect((await reg(rc)).paid_cents).toBe(750); // covered first (signed up first)
    expect((await reg(rd)).paid_cents).toBe(0);
    expect((await priced(ra)).refund_owed).toBe(false);
  });

  it("pulls credit from more than one of the payer's payments when needed", async () => {
    const { sid, a, b, ra, rb } = await regularAndFirstTimer();
    await payGroup(ra, 400);
    await payGroup(ra, 1100); // two payments; neither alone covers the 750 share below
    await bring(b, rb, ra); // A: amount 750, paid 1500, 750 credit spread across 2 rows

    const c = await createUser(db, "Casey");
    const rc = await signUp(c, sid);
    await cover(a, ra, [rc]);

    expect((await reg(rc)).paid_cents).toBe(750);
    const splitsForC = (
      await db.query<{ split_from: string; amount_cents: number }>(
        `select split_from, amount_cents from public.payments where registration_id = $1 order by amount_cents`,
        [rc],
      )
    ).rows;
    expect(splitsForC).toEqual([
      { split_from: expect.any(String), amount_cents: 350 },
      { split_from: expect.any(String), amount_cents: 400 },
    ]);
    expect(new Set(splitsForC.map((r) => r.split_from)).size).toBe(2);
    expect((await priced(ra)).refund_owed).toBe(false);
  });

  it("only takes what a partly-paid friend still owes, leaving the rest as the payer's refund", async () => {
    const { sid, a, b, ra, rb } = await regularAndFirstTimer();
    await payGroup(ra, 1500);
    await bring(b, rb, ra); // A: 750 credit

    const c = await createUser(db, "Casey");
    const rc = await signUp(c, sid); // owes 1500
    await db.query(
      `insert into public.payments (gmail_message_id, sender_name, amount_cents, registration_id)
       values (gen_random_uuid()::text, 'Casey', 1400, $1)`,
      [rc],
    ); // Casey already sent 1400 of their own; 100 left
    await cover(a, ra, [rc]);

    expect((await reg(rc)).paid_cents).toBe(1500); // 1400 of their own + the 100 still owed
    expect(await priced(ra)).toMatchObject({ paid_cents: 1400, refund_owed: true }); // only 100 of the 750 credit was used
  });

  it("doesn't settle credit, or touch refund_owed, once the session is over", async () => {
    const sid = await createSession(db);
    await db.query(`update public.sessions set deposit_cents = 1000 where id = $1`, [sid]);
    const host = await createUser(db, "Host", { admin: true });
    const a = await createUser(db, "Alex");
    const ra = await signUp(a, sid);
    const p1 = await db.query<{ id: string }>(`insert into public.payments (sender_name, amount_cents) values ('Alex', 1000) returning id`);
    await asService(db, `select public.ingest_apply_payment($1, $2, 'ref')`, [p1.rows[0].id, ra]);
    expect(await reg(ra)).toMatchObject({ status: "confirmed", refund_owed: false });

    // A host adds a guest who hasn't paid (no hold, so it never auto-expires); Alex covers them.
    await asUser(db, host, `select public.admin_add_player($1, null, 'Guest', null, 'full', false)`, [sid]);
    const guestReg = (
      await db.query<{ id: string }>(
        `select id from public.registrations where session_id = $1 and status = 'pending_payment' order by created_at desc limit 1`,
        [sid],
      )
    ).rows[0].id;
    await cover(a, ra, [guestReg]); // no credit yet, nothing to settle

    // The session ends; the tick releases Alex's deposit.
    await db.query(`update public.sessions set starts_at = now() - interval '3 hours', ends_at = now() - interval '1 hour' where id = $1`, [
      sid,
    ]);
    await asService(db, `select public.run_tick()`);
    expect((await reg(ra)).refund_owed).toBe(true);

    // A late duplicate e-Transfer for the deposit arrives unmatched; a host
    // assigns it to Alex's (already-confirmed) sign-up after the fact,
    // banking an unrelated credit on an already-ended session.
    const p2 = await db.query<{ id: string }>(`insert into public.payments (sender_name, amount_cents) values ('Alex', 1000) returning id`);
    await asUser(db, host, `select public.admin_assign_payment($1, $2)`, [p2.rows[0].id, ra]);
    expect((await reg(ra)).refund_owed).toBe(true);

    // The next tick must not move that credit onto the guest or reset the
    // deposit refund flag -- settling is a before-the-session feature.
    await asService(db, `select public.run_tick()`);
    expect((await reg(ra)).refund_owed).toBe(true);
    expect((await reg(guestReg)).paid_cents).toBe(0);
  });

  it("chains a credit split back to the root payment, not just its immediate parent", async () => {
    const { sid, a, b, ra, rb } = await regularAndFirstTimer();
    await cover(a, ra, [rb]); // X covers Y

    // X's transfer only partly pays Y (short on purpose): A owes 1500, so a
    // 1900 transfer leaves exactly 400 over for Y, who stays pending_payment.
    const root = await db.query<{ id: string }>(`insert into public.payments (sender_name, amount_cents) values ('Alex', 1900) returning id`);
    await asService(db, `select public.ingest_apply_group_payment($1, $2, 'ref')`, [root.rows[0].id, ra]);
    expect(await reg(rb)).toMatchObject({ status: "pending_payment", paid_cents: 400, covered_by: ra });
    const rbFirstSplit = (
      await db.query<{ id: string }>(`select id from public.payments where registration_id = $1 and split_from = $2`, [rb, root.rows[0].id])
    ).rows[0].id;

    // Y's cover link clears while still pending, so Y can pay the rest and later cover someone else.
    await asUser(db, b, `select public.decline_cover($1)`, [rb]);
    const own = await db.query<{ id: string }>(`insert into public.payments (sender_name, amount_cents) values ('Blake', 1100) returning id`);
    await asService(db, `select public.ingest_apply_payment($1, $2, 'ref')`, [own.rows[0].id, rb]);
    expect(await reg(rb)).toMatchObject({ status: "confirmed", paid_cents: 1500, covered_by: null });

    // A Bring a Friend discount lands on Y after the fact, banking a credit
    // whose first source (by created_at) is that split, not a root payment.
    // (A buddy must itself not be a first-timer -- Y already played, unlike X's friend B.)
    await db.query(`update public.profiles set attended_before = true where id = $1`, [b]);
    const c = await createUser(db, "Casey");
    const rc = await signUp(c, sid);
    await bring(c, rc, rb);
    expect(await priced(rb)).toMatchObject({ amount_cents: 750, paid_cents: 1500, refund_owed: true });

    const d = await createUser(db, "Dana");
    const rd = await signUp(d, sid);
    await cover(b, rb, [rd]);

    const rdSplits = (
      await db.query<{ split_from: string; amount_cents: number }>(
        `select split_from, amount_cents from public.payments where registration_id = $1 order by amount_cents`,
        [rd],
      )
    ).rows;
    expect(rdSplits).toEqual([
      { split_from: own.rows[0].id, amount_cents: 350 },
      { split_from: root.rows[0].id, amount_cents: 400 },
    ]);
    expect(rdSplits.map((r) => r.split_from)).not.toContain(rbFirstSplit);
  });

  it("returns one event per settled friend, not one per source payment it drew from", async () => {
    const { sid, a, b, ra, rb } = await regularAndFirstTimer();
    await payGroup(ra, 400);
    await payGroup(ra, 1100); // two payments, so the friend's share below draws from both
    await bring(b, rb, ra);

    const c = await createUser(db, "Casey");
    const rc = await signUp(c, sid);
    const res = await asUser<{ events: { event: string; registration_id: string; payment_id?: string }[] }>(
      db,
      a,
      `select public.set_covered_signups($1, $2::uuid[]) as events`,
      [ra, [rc]],
    );
    const forC = res.rows[0].events.filter((e) => e.registration_id === rc);
    expect(forC).toHaveLength(1);
  });
});
