// Monthly money for memberships. The first month (and any deposit) is paid at
// joining, which saves the card; each later month is charged to it off-session
// PAYMENTS_CONFIG.leaseChargeLeadDays before it starts, retried daily when it
// fails, and the membership ends if it still cannot be taken. The host's share
// is transferred escrowReleaseHours after a month starts. Every step selects by
// stored state and every Stripe write has an idempotency key, so a repeated
// run cannot charge or pay twice.
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const Membership = require("../models/Membership");
const MembershipDay = require("../models/MembershipDay");
const { londonDate } = require("./londonDay");
const User = require("../models/User");
const Property = require("../models/Property");
const sendEmail = require("./sendEmail");
const { PAYMENTS_CONFIG } = require("../config/payments");
const { listingName } = require("./listingName");

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PENDING_MINUTES = 60; // an unpaid join holds its place this long

// Same day of the month n months on, or that month's last day.
function addMonths(date, months) {
  const next = new Date(date);
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + months);
  const last = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(date.getUTCDate(), last));
  return next;
}

const periodDates = (startDate, index) => ({
  start: addMonths(startDate, index - 1),
  end: addMonths(startDate, index),
});

// When a membership cancelled now would stop: the end of what has been paid
// for, and never before the minimum term.
function endDateFor(membership, now = new Date()) {
  const paidThrough = membership.periods
    .filter((p) => p.status === "paid")
    .reduce((latest, p) => (p.end > latest ? p.end : latest), now);
  const committed = addMonths(membership.startDate || now, membership.terms.minimumMonths || 1);
  return paidThrough > committed ? paidThrough : committed;
}

const money = (pence) => `£${(pence / 100).toFixed(2)}`;

// Best effort: a failed email never stops a payment step.
async function tell(userId, subject, lines) {
  try {
    const user = await User.findById(userId).select("email firstName");
    if (!user?.email) return;
    await sendEmail({
      to: user.email,
      subject,
      html: [`Hi ${String(user.firstName || "there").replace(/[<>&]/g, "")},`, ...lines].map((line) => `<p>${line}</p>`).join(""),
    });
  } catch (err) {
    console.error("[Memberships] Email failed:", err.message);
  }
}

async function spaceName(propertyId) {
  const property = await Property.findById(propertyId).select("title listingType parentBuildingTitle");
  return String(listingName(property) || "your space").replace(/[<>&]/g, "");
}

const refundInFull = (piId) =>
  stripe.refunds.create({ payment_intent: piId }, { idempotencyKey: `membership-refund:${piId}` });

// Records one successful PaymentIntent. Safe to call again for the same one.
async function applyPayment(pi) {
  const id = pi.metadata?.membershipId;
  const index = Number(pi.metadata?.period);
  if (!id || !index) return false;
  const membership = await Membership.findById(id);
  if (!membership) return false;
  const period = membership.periods.find((p) => p.index === index);
  if (!period) return false;
  if (period.status === "paid") {
    // A second card payment for a month already paid goes straight back.
    if (period.paymentIntentId !== pi.id) await refundInFull(pi.id);
    return true;
  }
  if (membership.status === "ended") {
    await refundInFull(pi.id); // paid after the membership was already over
    return true;
  }

  const first = membership.status === "pending" && index === 1;
  const startDate = first ? new Date() : membership.startDate;
  const set = {
    "periods.$.status": "paid",
    "periods.$.paidAt": new Date(),
    "periods.$.paymentIntentId": pi.id,
    "periods.$.chargeId": typeof pi.latest_charge === "string" ? pi.latest_charge : pi.latest_charge?.id,
    paymentMethodId: typeof pi.payment_method === "string" ? pi.payment_method : pi.payment_method?.id,
  };
  if (first) {
    const dates = periodDates(startDate, 1);
    Object.assign(set, { status: "active", startDate, "periods.$.start": dates.start, "periods.$.end": dates.end });
  }
  // Matching on "not paid yet" lets the webhook and the confirm call race safely.
  const result = await Membership.updateOne(
    { _id: id, periods: { $elemMatch: { index, status: { $ne: "paid" } } } },
    { $set: set, $unset: { "periods.$.nextRetryAt": "", "periods.$.lastError": "" } }
  );
  if (!result.modifiedCount) return applyPayment(pi); // lost the race: re-read
  if (first) {
    const name = await spaceName(membership.property);
    await tell(membership.guest, "You're a member", [
      `Your membership of <strong>${name}</strong> has started: ${membership.terms.daysPerMonth} days a month for ${money(membership.pricePence)} a month.`,
    ]);
    await tell(membership.host, "You have a new member", [`Someone has joined the membership for <strong>${name}</strong>.`]);
  }
  return true;
}

// Gives back picked days from `from` onwards; days already had stay on record.
const releaseDays = (membershipId, from) =>
  MembershipDay.deleteMany({ membership: membershipId, date: { $gte: londonDate(from) } });

async function endMembership(membership, reason, now = new Date()) {
  const result = await Membership.updateOne(
    { _id: membership._id, status: { $ne: "ended" } },
    { $set: { status: "ended", endedAt: now, endReason: reason } }
  );
  if (!result.modifiedCount) return;
  await releaseDays(membership._id, now);
  const name = await spaceName(membership.property);
  const why = reason === "payment_failed" ? " because we couldn't take the monthly payment" : "";
  await tell(membership.guest, "Your membership has ended", [`Your membership of <strong>${name}</strong> has ended${why}.`]);
  await tell(membership.host, "A membership has ended", [`A membership of <strong>${name}</strong> has ended${why}.`]);
}

// One month charged to the saved card.
async function chargePeriod(membership, period, now = new Date()) {
  const attempt = (period.attempts || 0) + 1;
  const update = (set) => Membership.updateOne({ _id: membership._id, "periods.index": period.index }, { $set: set });
  try {
    const pi = await stripe.paymentIntents.create(
      {
        amount: membership.pricePence,
        currency: PAYMENTS_CONFIG.currency,
        customer: membership.customerId,
        payment_method: membership.paymentMethodId,
        off_session: true,
        confirm: true,
        transfer_group: `membership_${membership._id}`,
        description: `Membership month ${period.index}`,
        metadata: { membershipId: String(membership._id), period: String(period.index), type: "membership" },
      },
      { idempotencyKey: `membership:${membership._id}:${period.index}:${attempt}:${membership.paymentMethodId}` }
    );
    await update({ "periods.$.attempts": attempt, "periods.$.paymentIntentId": pi.id });
    if (pi.status === "succeeded") await applyPayment(pi);
  } catch (err) {
    const failed = {
      "periods.$.attempts": attempt,
      "periods.$.status": "failed",
      "periods.$.lastError": err.decline_code || err.code || err.message,
    };
    // The first try plus leaseRetryDays daily retries, then the membership ends.
    if (attempt <= PAYMENTS_CONFIG.leaseRetryDays) {
      await update({ ...failed, "periods.$.nextRetryAt": new Date(now.getTime() + DAY_MS) });
      if (attempt === 1) {
        await tell(membership.guest, "Action needed: your membership payment didn't go through", [
          `We couldn't take ${money(membership.pricePence)} for your membership. We'll try again daily for ${PAYMENTS_CONFIG.leaseRetryDays} days, or you can pay with another card under Memberships in your account.`,
        ]);
      }
    } else {
      await update(failed);
      await endMembership(membership, "payment_failed", now);
    }
  }
}

async function dropUnpaidJoins(now) {
  const stale = await Membership.find({
    status: "pending",
    updatedAt: { $lte: new Date(now.getTime() - PENDING_MINUTES * 60 * 1000) },
  });
  for (const membership of stale) {
    try {
      const piId = membership.periods[0]?.paymentIntentId;
      if (piId) {
        const pi = await stripe.paymentIntents.retrieve(piId);
        if (pi.status === "succeeded") {
          await applyPayment(pi);
          continue;
        }
        if (pi.status !== "canceled") await stripe.paymentIntents.cancel(piId);
      }
      await Membership.updateOne(
        { _id: membership._id, status: "pending" },
        { $set: { status: "ended", endedAt: now, endReason: "not_paid" } }
      );
    } catch (err) {
      console.error(`[Memberships] Could not drop unpaid join ${membership._id}:`, err.message);
    }
  }
}

async function billActive(now) {
  const active = await Membership.find({ status: "active" });
  for (const membership of active) {
    try {
      if (membership.endsAt && membership.endsAt <= now) {
        await endMembership(membership, "cancelled", now);
        continue;
      }
      const last = membership.periods[membership.periods.length - 1];
      if (last.status === "failed") {
        if (last.nextRetryAt && last.nextRetryAt <= now) await chargePeriod(membership, last, now);
        continue;
      }
      if (last.status === "due") {
        // Opened but the run stopped before charging.
        if (!last.paymentIntentId) await chargePeriod(membership, last, now);
        continue;
      }
      // A month is only opened once the one before it is paid.
      const index = last.index + 1;
      const dates = periodDates(membership.startDate, index);
      const dueFrom = new Date(dates.start.getTime() - PAYMENTS_CONFIG.leaseChargeLeadDays * DAY_MS);
      if (dueFrom > now || (membership.endsAt && dates.start >= membership.endsAt)) continue;
      const period = { index, ...dates, status: "due", attempts: 0 };
      const added = await Membership.updateOne(
        { _id: membership._id, "periods.index": { $ne: index } },
        { $push: { periods: period } }
      );
      if (added.modifiedCount) await chargePeriod(membership, period, now);
    } catch (err) {
      console.error(`[Memberships] Billing failed for ${membership._id}:`, err.message);
    }
  }
}

async function payHosts(now) {
  const cutoff = new Date(now.getTime() - PAYMENTS_CONFIG.escrowReleaseHours * HOUR_MS);
  const ready = await Membership.find({
    periods: { $elemMatch: { status: "paid", transferId: { $exists: false }, start: { $lte: cutoff } } },
  });
  for (const membership of ready) {
    const host = await User.findById(membership.host).select("stripeAccountId");
    if (!host?.stripeAccountId) {
      console.warn(`[Memberships] Host ${membership.host} has no Stripe account -- skipping ${membership._id}`);
      continue;
    }
    for (const period of membership.periods) {
      if (period.status !== "paid" || period.transferId || period.start > cutoff || membership.hostPence <= 0) continue;
      try {
        const transfer = await stripe.transfers.create(
          {
            amount: membership.hostPence,
            currency: PAYMENTS_CONFIG.currency,
            destination: host.stripeAccountId,
            source_transaction: period.chargeId,
            transfer_group: `membership_${membership._id}`,
            metadata: { membershipId: String(membership._id), period: String(period.index), type: "membership_payout" },
          },
          { idempotencyKey: `membership-payout:${membership._id}:${period.index}` }
        );
        await Membership.updateOne(
          { _id: membership._id, "periods.index": period.index },
          { $set: { "periods.$.transferId": transfer.id, "periods.$.transferredAt": now } }
        );
      } catch (err) {
        console.error(`[Memberships] Payout failed for ${membership._id} month ${period.index}:`, err.message);
      }
    }
  }
}

// The deposit goes back once a membership is over, after the same window hosts
// have to report damage on a booking.
async function returnDeposits(now) {
  const due = await Membership.find({
    status: "ended",
    depositPence: { $gt: 0 },
    depositHeld: { $ne: true },
    depositRefundedAt: { $exists: false },
    "periods.0.status": "paid",
    endedAt: { $lte: new Date(now.getTime() - PAYMENTS_CONFIG.claimWindowHours * HOUR_MS) },
  });
  for (const membership of due) {
    try {
      await stripe.refunds.create(
        { payment_intent: membership.periods[0].paymentIntentId, amount: membership.depositPence },
        { idempotencyKey: `membership-deposit:${membership._id}` }
      );
      await Membership.updateOne({ _id: membership._id }, { $set: { depositRefundedAt: now } });
    } catch (err) {
      console.error(`[Memberships] Deposit refund failed for ${membership._id}:`, err.message);
    }
  }
}

async function runMembershipBilling(now = new Date()) {
  await dropUnpaidJoins(now);
  await billActive(now);
  await payHosts(now);
  await returnDeposits(now);
}

module.exports = { addMonths, periodDates, endDateFor, releaseDays, applyPayment, chargePeriod, endMembership, runMembershipBilling, PENDING_MINUTES };
