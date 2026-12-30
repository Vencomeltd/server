// The automatic first reply a guest gets while waiting for the host. It speaks
// as VenCome, never as the host, and only repeats what the listing says.
const Booking = require("../models/Booking");
const Message = require("../models/Message");
const Property = require("../models/Property");

const pounds = (value) => `£${Number(value).toLocaleString("en-GB", { maximumFractionDigits: 2 })}`;

// pricing.<unit> is the price without VAT; pricing.vat.<unit> says how the host
// charges it (see utils/vatPricing.js).
function priceLine(pricing = {}) {
  const legacy = { hourly: pricing.pricingType === "HOURLY" && pricing.hourlyPrice, daily: pricing.pricingType === "DAILY" && pricing.weekdayPrice };
  const units = [["hourly", "per hour"], ["daily", "per day"], ["weekly", "per week"], ["monthly", "per month"], ["annual", "per year"]];
  const parts = [];
  for (const [unit, label] of units) {
    const price = pricing[unit] || legacy[unit];
    if (!price) continue;
    const tax = pricing.vat?.[unit];
    let part = `${pounds(price)} ${label}`;
    if (tax?.status === "excludes") part += " plus VAT";
    if (tax?.status === "includes") part = `${pounds(tax.grossPence / 100)} ${label} including VAT`;
    if (unit === "monthly" && pricing.minimumTermMonths) part += ` (minimum ${pricing.minimumTermMonths} months)`;
    if (unit === "hourly" && (pricing.hourlyDayPricing?.length || pricing.activityRates?.length)) {
      part += " (some days or activities are priced differently, see the listing)";
    }
    parts.push(part);
  }
  if (pricing.weeklySlots?.slots?.length) parts.push("weekly performance slots (see the listing)");
  return parts.join(", ");
}

function hoursLine(availability = {}) {
  const days = availability.openDays || [];
  if (!days.length) return "";
  const named = days.length === 7 ? "every day" : [...days].join(", ");
  if (availability.hoursMode === "custom") return `${named} (hours vary by day)`;
  if (availability.is24Hours) return `${named}, 24 hours`;
  if (availability.openTime && availability.closeTime) return `${named}, ${availability.openTime} to ${availability.closeTime}`;
  return named;
}

function firstReplyText(listing = {}) {
  const capacity = listing.unitDetails?.capacity || listing.features?.capacity || listing.features?.seatCapacity;
  const details = [
    ["Price", priceLine(listing.pricing)],
    ["Capacity", capacity ? `up to ${capacity} ${Number(capacity) === 1 ? "person" : "people"}` : ""],
    ["Open", hoursLine(listing.availability)],
    // Area only: the full address is not given out before a booking.
    ["Area", [listing.location?.neighborhood, listing.location?.city].filter(Boolean).join(", ")],
    ["Amenities", (listing.features?.amenities || []).slice(0, 10).join(", ")],
  ]
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}: ${value}`);

  return [
    "Hi, this is an automatic reply from VenCome, not from the host. Your message has been sent to the host, who will answer here.",
    ...(details.length ? [`While you wait, here is what the listing says:\n${details.join("\n")}`] : []),
    "The listing page has the full details.",
  ].join("\n\n");
}

// Call after a guest's message is saved. Does nothing unless it is the first
// message of the conversation, or if the guest already has a booking there.
// Never lets a problem here fail the guest's own message.
async function sendFirstReply({ conversationId, propertyId, guestId, io }) {
  try {
    if (!propertyId) return;
    if ((await Message.countDocuments({ conversation: conversationId })) !== 1) return;
    if (await Booking.exists({ property: propertyId, guest: guestId, status: { $in: ["pending", "confirmed", "completed"] } })) return;
    const listing = await Property.findById(propertyId).select("pricing features availability location unitDetails");
    if (!listing) return;
    // read: true -- it must not count as an unread message for the host. The
    // conversation preview keeps showing the guest's own words.
    const reply = await Message.create({
      conversation: conversationId,
      fromVenCome: true,
      automated: true,
      read: true,
      text: firstReplyText(listing.toObject ? listing.toObject() : listing),
    });
    io?.to(String(conversationId)).emit("message", reply);
  } catch (err) {
    console.error("VenCome first reply failed:", err.message);
  }
}

module.exports = { sendFirstReply, firstReplyText };
