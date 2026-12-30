const { listingName } = require("../utils/listingName");
const express = require("express");
const { generateInvoicePDF } = require("../utils/generateInvoice");
const { publicHost, publicHostPopulate, HOST_NAME_FIELDS } = require("../utils/hostName");
const Booking = require("../models/Booking");
const Property = require("../models/Property");
const Payment = require("../models/Payment");
const auth = require("../middleware/auth");
const sendEmail = require("../utils/sendEmail");
const sendSMS = require("../utils/sendSMS");
const User = require("../models/User");
const router = express.Router();
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const privateFiles = require("../utils/privateFiles");
const { randomUUID, createHash } = require("crypto");
const uploadToR2 = require("../utils/uploadService");
const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
const {
  getUnitOccupancy,
  isFullyBooked,
  pickAvailableUnit,
  occupyingBookingFilter,
} = require("../utils/unitAvailability");
const { cancelUnpaidBookings } = require("../utils/bookingHold");
const MembershipDay = require("../models/MembershipDay");
const { londonDate } = require("../utils/londonDay");
const { sendSeriesDecisionEmail, breakdownRows, openingHoursRows } = require("../utils/bookingNotifications");
const { renderEmail, escapeHtml, blocks: emailBlocks } = require("../utils/emailTemplates");
const { readBookingReason } = require("../utils/bookingReason");
const { recurringDays, ukDay, ukMinutes } = require("../utils/recurrence");
const { quote: quotePrice, addExtras, TAX_KEY } = require("../utils/vatPricing");
const PlatformSettings = require("../models/PlatformSettings");
const {
  calculateDailyPriceWithBreakdown,
  findActivity,
  calculateHourlyPriceWithBreakdown,
  resolveDayHours,
} = require("../utils/pricing");
const { DEFAULT_BLOCK_HOURS } = require("../utils/specialRates");
const { slotBookings } = require("../utils/weeklySlots");
const { resolveCommissionRate } = require("../utils/commission");
const { PAYMENTS_CONFIG, isPaymentsV2Enabled } = require("../config/payments");
const { getRefundTier } = require("../utils/paymentsV2/amounts");
const { refundBookingPayment } = require("../utils/paymentsV2/cancel");
const { cancelDeposit: cancelV2Deposit } = require("../utils/paymentsV2/depositHold");
const { creditDepositToWallet, refundDeposit } = require("../utils/wallet");
const googleCalendar = require("../utils/googleCalendar");
const outlookCalendar = require("../utils/outlookCalendar");

// Pushes a confirmed booking out to the host's connected Google/Outlook
// calendar so it shows up alongside their other events, with the actual
// check-in/check-out time (not just the date). Only Google and Outlook
// support creating an event this way -- Cal.com, Calendly, and Apple
// Calendar are pull-only on VenCome's side (see their respective utils/*
// files for why), so a booking never pushes out to those three, only pulls
// blocks in from them. Never throws -- calendar sync is a convenience, it
// should never be able to break the booking flow itself.
async function pushBookingToHostCalendars(booking, property) {
  try {
    const hostUser = await User.findById(booking.host).select(
      "googleCalendar outlookCalendar"
    );
    if (!hostUser) return;

    const eventPayload = {
      summary: `VenCome booking — ${listingName(property)}`,
      description: `Booking ref ${booking._id.toString().slice(-8).toUpperCase()} via VenCome.`,
      location: property.location?.address || listingName(property),
      start: booking.checkIn,
      end: booking.checkOut,
    };

    let changed = false;

    if (!booking.googleCalendarEventId && hostUser.googleCalendar?.connected) {
      try {
        booking.googleCalendarEventId = await googleCalendar.createEvent(
          hostUser.googleCalendar.refreshToken,
          eventPayload
        );
        changed = true;
      } catch (calErr) {
        console.error(`Google Calendar push failed for booking ${booking._id}:`, calErr.message);
      }
    }

    if (!booking.outlookCalendarEventId && hostUser.outlookCalendar?.connected) {
      try {
        booking.outlookCalendarEventId = await outlookCalendar.createEvent(
          hostUser.outlookCalendar.refreshToken,
          eventPayload
        );
        changed = true;
      } catch (calErr) {
        console.error(`Outlook push failed for booking ${booking._id}:`, calErr.message);
      }
    }

    if (changed) await booking.save();
  } catch (err) {
    console.error(`Calendar push error for booking ${booking._id}:`, err.message);
  }
}

const pdfStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = "uploads/temp/";
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + "-" + file.originalname);
  },
});

const uploadPdf = multer({
  storage: pdfStorage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype !== "application/pdf") {
      return cb(new Error("Only PDF files are allowed"), false);
    }
    cb(null, true);
  },
});

// A building is enquiry-only: guests message the host instead (POST
// /messages/enquiry). Its rooms (units) are booked like any listing, while
// they are active, not let, and in an active building.
const ENQUIRY_ONLY_TYPES = ["building"];
const ENQUIRY_ONLY_ERROR = "This listing is enquiry-only. Please send the host a message instead.";

// Why a room cannot be booked right now, or null. (Rooms are never booked once
// let, deactivated or deleted, nor when their building is.)
async function roomNotBookableReason(room) {
  if (!room.isActive) return "This room is not available to book.";
  if (room.unitDetails?.availability?.status === "let") return "This room has been let and is not available to book.";
  const building = await Property.findById(room.parentBuilding).select("isActive");
  if (!building || !building.isActive) return "This room is not available to book.";
  return null;
}

// Validates, prices and saves one booking. Returns { status, body }: body is
// the saved booking on success, or { error }. POST / and POST /group share
// it, so a series gets exactly the same checks and pricing as one booking.
// With dryRun the booking is fully checked and priced but not saved.
async function createBooking({
  guestId,
  propertyId,
  checkIn,
  checkOut,
  guests,
  pricingUnit,
  extras,
  licensePdfUrl,
  reason,
  groupId,
  lease,
  activity,
  // Set only by POST /weekly-slot: the slot's name and this date's share of
  // the week's price. Never taken from a request body.
  slot,
  dryRun,
}) {
  // The checks below were written inside the route handler; this stand-in
  // turns each `return res.status(code).json(body)` into { status, body }.
  const res = { status: (status) => ({ json: (body) => ({ status, body }) }) };

  // 1. Find property
  const property = await Property.findOne({ _id: propertyId }).populate(
    "host"
  );
  if (!property) {
    return res
      .status(404)
      .json({ error: "Property not found or unavailable" });
  }
  if (ENQUIRY_ONLY_TYPES.includes(property.listingType)) {
    return res.status(400).json({ error: ENQUIRY_ONLY_ERROR });
  }
  if (property.listingType === "unit") {
    const reason = await roomNotBookableReason(property);
    if (reason) return res.status(400).json({ error: reason });
  }

  // 2. Parse and validate dates
  const checkInDate = new Date(checkIn);
  const checkOutDate = new Date(checkOut);

  if (isNaN(checkInDate) || isNaN(checkOutDate)) {
    return res.status(400).json({ error: "Invalid date format" });
  }
  if (checkOutDate < checkInDate) {
    return res
      .status(400)
      .json({ error: "Check-out must be after check-in" });
  }
  if (checkOutDate < new Date()) {
    return res.status(400).json({ error: "Cannot book in the past" });
  }

  // A guest who went Back from checkout and is retrying the same dates
  // shouldn't be blocked by their own unfinished attempt -- cancel it.
  // Only attempts with no payment taken or card authorised yet.
  await cancelUnpaidBookings(
    { guest: guestId, property: property._id, checkIn: { $lt: checkOutDate }, checkOut: { $gt: checkInDate } },
    "guest"
  );

  // 3/4. Prevent double booking -- checks both existing bookings and
  // host-blocked dates together, accounting for Property.unitsCount
  // (identical bookable units, e.g. 5 chairs on one listing) so up to
  // unitsCount overlapping bookings can coexist instead of only 1.
  const occupancy = await getUnitOccupancy(property, checkInDate, checkOutDate);
  if (isFullyBooked(occupancy, property.unitsCount)) {
    return res.status(409).json({ error: "These dates are unavailable" });
  }
  const assignedUnit = pickAvailableUnit(occupancy, property.unitsCount);

  // 5. Check availability setting
  if (property.availability && property.availability !== "all") {
    const days = [];
    const cursor = new Date(checkInDate);
    while (cursor < checkOutDate) {
      days.push(cursor.getDay());
      cursor.setDate(cursor.getDate() + 1);
    }
    if (property.availability === "weekdays") {
      const hasWeekend = days.some((d) => d === 0 || d === 6);
      if (hasWeekend) {
        return res
          .status(409)
          .json({ error: "This space is only available on weekdays" });
      }
    }
    if (property.availability === "weekends") {
      const hasWeekday = days.some((d) => d >= 1 && d <= 5);
      if (hasWeekday) {
        return res
          .status(409)
          .json({ error: "This space is only available on weekends" });
      }
    }
  }

  // 5b. Check open days — if host has set specific days,
  // all booking days must be within those days
  // A lease month spans every day of the month, closed days included -- the
  // tenant has the space for the whole month.
  const availOpenDays = lease ? [] : property.availability?.openDays || [];
  if (availOpenDays.length > 0) {
    const DAY_MAP = {
      sunday: 0, monday: 1, tuesday: 2, wednesday: 3,
      thursday: 4, friday: 5, saturday: 6,
    };
    const allowedDayNumbers = availOpenDays.map(
      (d) => DAY_MAP[d.toLowerCase()]
    ).filter((d) => d !== undefined);

    if (allowedDayNumbers.length > 0) {
      const bookedDays = [];
      const cur = new Date(checkInDate);
      while (cur < checkOutDate) {
        bookedDays.push(cur.getDay());
        cur.setDate(cur.getDate() + 1);
      }
      const hasClosedDay = bookedDays.some(
        (d) => !allowedDayNumbers.includes(d)
      );
      if (hasClosedDay) {
        return res.status(409).json({
          error: "One or more selected days are outside the space's open days",
        });
      }
    }
  }

  // Resolve daily/hourly price and which duration type this booking
  // actually is. Needed here (not just for pricing below) because the
  // open-hours check right after this must only ever apply to HOURLY
  // bookings -- a per-day/week/month/year booking isn't tied to a
  // single hour-of-day window, so it should never be blocked by one.
  const dailyPrice = Number(property.pricing.weekdayPrice) ||
                     Number(property.pricing.daily) || 0;
  const hourlyPrice = Number(property.pricing.hourlyPrice) ||
                      Number(property.pricing.hourly) || 0;

  // Use explicit pricingUnit from frontend if provided,
  // otherwise fall back to auto-detection
  if (pricingUnit === "slot" && !slot) {
    return res.status(400).json({ error: "Weekly slots are booked from the slot list on the listing" });
  }
  const effectivePricingType = (() => {
    if (slot) return "SLOT";
    if (pricingUnit === "hour") return "HOURLY";
    if (pricingUnit === "halfday") return "HALFDAY";
    if (pricingUnit === "day") return "DAILY";
    if (pricingUnit === "week") return "WEEKLY";
    if (pricingUnit === "month") return "MONTHLY";
    if (pricingUnit === "year") return "ANNUAL";
    // Fallback: auto-detect from property pricing config
    if (property.pricing.pricingType === "HOURLY") return "HOURLY";
    if (property.pricing.pricingType === "DAILY") {
      return dailyPrice > 0 ? "DAILY" : hourlyPrice > 0 ? "HOURLY" : "DAILY";
    }
    if (dailyPrice > 0) return "DAILY";
    if (hourlyPrice > 0) return "HOURLY";
    return "DAILY";
  })();

  // 5c. Check open hours — only applies to HOURLY bookings. Daily,
  // weekly, monthly, and annual bookings are for the full day(s)
  // selected and must not be blocked by a listing's hour-of-day
  // opening window (that only makes sense for hourly slots).
  // Resolves per-day-of-week hours when the listing uses custom hours
  // (availability.hoursMode === "custom") -- the flat openTime/closeTime
  // above stay empty in that mode, so reading them directly here used to
  // silently skip this check entirely for those listings.
  const dayWindow = resolveDayHours(checkInDate, property.availability);

  const flexibleHalfDay = effectivePricingType === "HALFDAY" && property.pricing.halfDayMode === "flexible";

  if ((effectivePricingType === "HOURLY" || flexibleHalfDay) && dayWindow && dayWindow.openTime && dayWindow.closeTime) {
    const { openTime, closeTime } = dayWindow;
    const [openH, openM] = openTime.split(":").map(Number);
    const [closeH, closeM] = closeTime.split(":").map(Number);

    // Opening hours are UK times, so compare in UK time (UTC is an hour
    // out during British Summer Time).
    const checkInMinutes = ukMinutes(checkInDate);
    const checkOutMinutes = ukMinutes(checkOutDate);
    const openMinutes = openH * 60 + openM;
    const closeMinutes = closeH * 60 + closeM;

    // A flexible half day can start late enough to run past midnight.
    const pastMidnight = flexibleHalfDay && ukDay(checkInDate) !== ukDay(checkOutDate);
    if (checkInMinutes < openMinutes || checkOutMinutes > closeMinutes || pastMidnight) {
      return res.status(409).json({
        error: `This space is only available between ${openTime} and ${closeTime}`,
      });
    }
  }

  // 6. Calculate total price
  let totalPrice = 0;
  let totalNights = 0;
  let totalHours = 0;
  let totalUnits = 0;
  let priceBreakdown = [];
  const chosenActivity = effectivePricingType === "HOURLY" && activity ? findActivity(property.pricing, activity) : undefined;

  const pricingType = property.pricing.pricingType || "DAILY";
  // dailyPrice, hourlyPrice, and effectivePricingType are already
  // resolved above (needed early for the open-hours gate in 5c).

  const diffMs = checkOutDate - checkInDate;
  const diffHours = diffMs / (1000 * 60 * 60);

  const weeklyPrice = Number(property.pricing.weekly) || 0;
  const monthlyPrice = Number(property.pricing.monthly) || 0;
  const annualPrice = Number(property.pricing.annual) || 0;

  if (effectivePricingType === "HOURLY") {
    if (diffHours < 1) {
      return res.status(400).json({ error: "Minimum 1 hour required" });
    }
    const minBookingHours = Number(property.minBookingHours) || 0;
    if (minBookingHours > 0 && diffHours < minBookingHours) {
      return res.status(400).json({
        error: `This space has a minimum booking of ${minBookingHours} hour${minBookingHours === 1 ? "" : "s"}`,
        minBookingHours,
      });
    }
    if (hourlyPrice <= 0) {
      return res.status(400).json({ error: "Hourly price not configured for this space" });
    }
    if (activity && !chosenActivity) {
      return res.status(400).json({ error: "This space no longer offers that activity price. Please refresh the page and choose again." });
    }
    totalHours = Math.ceil(diffHours * 10) / 10;
    totalUnits = totalHours;
    {
      const hourlyResult = calculateHourlyPriceWithBreakdown(
        checkInDate,
        totalHours,
        property.pricing,
        chosenActivity?.name
      );
      totalPrice = hourlyResult.totalPrice;
      priceBreakdown = hourlyResult.breakdown;
    }

  } else if (effectivePricingType === "HALFDAY") {
    const halfDayPrice = Number(property.pricing.halfDay) || 0;
    if (halfDayPrice <= 0 || dailyPrice <= 0) {
      return res.status(400).json({ error: "This space does not offer half-day bookings" });
    }
    const minutes = (time) => Number(time?.slice(0, 2)) * 60 + Number(time?.slice(3));
    const hours = property.pricing.halfDayHours || {};
    const isSlot = ukDay(checkInDate) === ukDay(checkOutDate) && [
      [hours.amStart, hours.amEnd],
      [hours.pmStart, hours.pmEnd],
    ].some(([start, end]) => ukMinutes(checkInDate) === minutes(start) && ukMinutes(checkOutDate) === minutes(end) && minutes(start) < minutes(end));
    if (flexibleHalfDay) {
      const length = property.pricing.halfDayLength || DEFAULT_BLOCK_HOURS;
      if (diffHours !== length) {
        return res.status(400).json({ error: `Please choose a start time for your ${length} hours` });
      }
    } else if (!isSlot) {
      return res.status(400).json({ error: "Please choose the morning or the afternoon half day" });
    }
    totalUnits = 1;
    totalPrice = halfDayPrice;

  } else if (effectivePricingType === "SLOT") {
    totalUnits = 1;
    totalPrice = slot.price;

  } else if (effectivePricingType === "DAILY") {
    if (dailyPrice <= 0) {
      return res.status(400).json({ error: "Daily price not configured for this space" });
    }
    // Count calendar days (date difference only, ignore time)
    const checkInDay = new Date(checkInDate.getFullYear(), checkInDate.getMonth(), checkInDate.getDate());
    const checkOutDay = new Date(checkOutDate.getFullYear(), checkOutDate.getMonth(), checkOutDate.getDate());
    const calendarDays = Math.round((checkOutDay - checkInDay) / (1000 * 60 * 60 * 24));
    if (property.bookingSettings?.singleDayOnly && calendarDays > 1) {
      return res.status(400).json({
        error: "This space only accepts single-day bookings — please select one calendar day",
      });
    }
    totalNights = Math.max(1, calendarDays);
    totalUnits = totalNights;
    {
      const dailyResult = calculateDailyPriceWithBreakdown(
        checkInDate,
        totalNights,
        dailyPrice,
        property.pricing.customDayPricing
      );
      totalPrice = dailyResult.totalPrice;
      priceBreakdown = dailyResult.breakdown;
    }

  } else if (effectivePricingType === "WEEKLY") {
    if (weeklyPrice <= 0) {
      return res.status(400).json({ error: "Weekly price not configured for this space" });
    }
    const checkInDay = new Date(checkInDate.getFullYear(), checkInDate.getMonth(), checkInDate.getDate());
    const checkOutDay = new Date(checkOutDate.getFullYear(), checkOutDate.getMonth(), checkOutDate.getDate());
    const calendarDays = Math.round((checkOutDay - checkInDay) / (1000 * 60 * 60 * 24));
    totalUnits = Math.max(1, Math.ceil(calendarDays / 7));
    const graduated = property.pricing.graduatedWeekly;
    if (graduated?.enabled && graduated.thresholdWeeks > 0 && totalUnits > graduated.thresholdWeeks) {
      const weeksAtBase = graduated.thresholdWeeks;
      const weeksAtSteppedRate = totalUnits - graduated.thresholdWeeks;
      totalPrice = weeksAtBase * weeklyPrice + weeksAtSteppedRate * (graduated.rateAfterThreshold || weeklyPrice);
    } else {
      totalPrice = totalUnits * weeklyPrice;
    }

  } else if (effectivePricingType === "MONTHLY") {
    if (monthlyPrice <= 0) {
      return res.status(400).json({ error: "Monthly price not configured for this space" });
    }
    const checkInDay = new Date(checkInDate.getFullYear(), checkInDate.getMonth(), checkInDate.getDate());
    const checkOutDay = new Date(checkOutDate.getFullYear(), checkOutDate.getMonth(), checkOutDate.getDate());
    const calendarDays = Math.round((checkOutDay - checkInDay) / (1000 * 60 * 60 * 24));
    totalUnits = Math.max(1, Math.ceil(calendarDays / 31));
    totalPrice = totalUnits * monthlyPrice;

  } else if (effectivePricingType === "ANNUAL") {
    if (annualPrice <= 0) {
      return res.status(400).json({ error: "Annual price not configured for this space" });
    }
    const checkInDay = new Date(checkInDate.getFullYear(), checkInDate.getMonth(), checkInDate.getDate());
    const checkOutDay = new Date(checkOutDate.getFullYear(), checkOutDate.getMonth(), checkOutDate.getDate());
    const calendarDays = Math.round((checkOutDay - checkInDay) / (1000 * 60 * 60 * 24));
    totalUnits = Math.max(1, Math.ceil(calendarDays / 366));
    totalPrice = totalUnits * annualPrice;

  } else {
    return res.status(400).json({ error: "Invalid pricing type" });
  }

  // 7. Add extras
  const validExtras = Array.isArray(property.extras) ? property.extras : [];
  const selectedExtras = validExtras.filter((e) => extras.includes(e.name));
  // Add-ons are priced after discounts, each with its own VAT (see addExtras).

  // 8. Apply discounts
  let discount = 0;
  // A weekly slot's price is the host's flat figure: no daily discounts.
  if (property.pricing.pricingType === "DAILY" && !slot) {
    if (property.pricing.discounts?.newListing)
      discount += totalPrice * 0.2;
    // "Booking within a few days of arrival" -- 48h is the common
    // last-minute-deal threshold and matches the discount's own copy
    // in CreateSpace.jsx/EditSpace.jsx ("within a few days of arrival").
    const hoursUntilCheckIn = (checkInDate - new Date()) / (1000 * 60 * 60);
    if (hoursUntilCheckIn <= 48 && property.pricing.discounts?.lastMinute)
      discount += totalPrice * 0.01;
    if (totalNights >= 7 && property.pricing.discounts?.weekly)
      discount += totalPrice * 0.1;
    if (totalNights >= 30 && property.pricing.discounts?.monthly)
      discount += totalPrice * 0.2;
  }
  // Extended Hours Discount -- HOURLY bookings only, host sets their own
  // rate (0 = disabled), applies once a single booking exceeds 3 hours.
  if (effectivePricingType === "HOURLY" && totalHours > 3) {
    const extendedHoursRate = Number(property.pricing.discounts?.extendedHours) || 0;
    if (extendedHoursRate > 0) {
      discount += totalPrice * (extendedHoursRate / 100);
    }
  }
  totalPrice = Math.round((totalPrice - discount) * 100) / 100;
  if (isNaN(totalPrice) || totalPrice < 0) totalPrice = 0;

  // Commission rate: fixed for ANNUAL/MONTHLY, otherwise the platform
  // default unless the property's market has an active override — see
  // utils/commission.js and the admin Commission Settings page.
  const commissionRate = await resolveCommissionRate(effectivePricingType, property, {
    termMonths: lease?.months || totalUnits,
  });

  // totalPrice so far is the core price (ex VAT). Add utilities and VAT
  // from the listing's settings for this unit, and take commission from the
  // core only -- utils/vatPricing.js, the same function the site shows.
  // A listing with no VAT settings comes out exactly as before.
  const { commissionBase } = await PlatformSettings.getSettings();
  const pricingBreakdown = addExtras(quotePrice({
    corePence: Math.round(totalPrice * 100),
    quantity: totalUnits,
    tax: slot ? slot.tax : property.pricing?.vat?.[TAX_KEY[effectivePricingType]],
    commissionRate,
    commissionBase,
  }), selectedExtras, commissionRate);
  totalPrice = pricingBreakdown.totalPence / 100;
  const platformFee = pricingBreakdown.commissionPence / 100;
  const hostAmount = pricingBreakdown.hostPayoutPence / 100;

  // 9. Create booking
  const isInstantBook = Boolean(property.bookingSettings?.instantBook);
  // Only pending bookings need a host decision, so only they get a
  // token -- lets the "New booking request" email carry one-click
  // Approve/Decline links (see /:id/quick-action below) without the
  // host having to log in first.
  const hostActionToken = isInstantBook ? undefined : randomUUID();
  const booking = new Booking({
    property: propertyId,
    guest: guestId,
    host: property.host._id,
    checkIn: checkInDate,
    checkOut: checkOutDate,
    unitIndex: assignedUnit,
    guests: guests || 1,
    reason,
    extras: selectedExtras,
    totalPrice,
    platformFee,
    hostAmount,
    pricingBreakdown,
    // Optional security deposit, charged alongside rent as a second
    // Stripe Checkout line item (see routes/payments.js) but kept
    // entirely separate from totalPrice/platformFee/hostAmount above --
    // it must never factor into commission or the rent escrow-release
    // transfer, only into the host's wallet (see HostWallet).
    deposit: {
      // Legacy deposit is off while payments v2 is on -- v2 handles the
      // deposit itself (card hold / charged), never inside the rent charge.
      amount: !isPaymentsV2Enabled() && property.deposit?.enabled ? property.deposit.amount : 0,
      status: "none",
    },
    discountApplied: Math.round(discount * 100) / 100,
    // Gated on effectivePricingType (what this booking actually used),
    // not property.pricing.pricingType (the property's single default
    // tier) -- a property can have multiple pricing tiers enabled, so
    // those can differ, and using the wrong one silently dropped
    // totalNights/totalHours for any booking made on a non-default tier.
    totalNights:
      effectivePricingType === "DAILY" ? totalNights : undefined,
    totalHours:
      effectivePricingType === "HOURLY"
        ? Number(totalHours.toFixed(2))
        : undefined,
    pricingUnit: pricingUnit || (
      {
        HOURLY: "hour",
        HALFDAY: "halfday",
        DAILY: "day",
        WEEKLY: "week",
        MONTHLY: "month",
        ANNUAL: "year",
        SLOT: "slot",
      }[effectivePricingType]
    ),
    totalUnits,
    activity: chosenActivity?.name,
    slotName: slot?.name,
    // Only HOURLY/DAILY populate this (see calculation above) --
    // WEEKLY/MONTHLY/ANNUAL bookings span all 7 days regardless of
    // start day, so day-of-week variance isn't meaningful for them.
    priceBreakdown,
    // Snapshot the exact terms text the customer agreed to (validated
    // above), plus when -- guest identity is already captured via the
    // `guest` field above, so together this is a permanent record of
    // what was agreed to, when, and by whom.
    listingTermsSnapshot: property.listingTerms?.trim() || undefined,
    listingTermsAgreedAt: property.listingTerms?.trim() ? new Date() : undefined,
    status: isInstantBook ? "confirmed" : "pending",
    ...(isInstantBook && { instantBook: true }),
    licensePdfUrl,
    ...(hostActionToken && {
      hostActionToken,
      hostActionTokenExpires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    }),
  });

  if (groupId) booking.groupId = groupId;
  if (lease) {
    booking.lease = {
      months: lease.months,
      minimumMonths: lease.minimumMonths,
      index: lease.index,
      // Month 1 is paid at checkout; the rest are charged before they start.
      ...(lease.index > 1 && {
        chargeStatus: "scheduled",
        chargeAt: new Date(checkInDate.getTime() - PAYMENTS_CONFIG.leaseChargeLeadDays * 24 * 60 * 60 * 1000),
      }),
    };
  }
  if (dryRun) return { status: 200, body: booking };
  await booking.save();
  await booking.populate(["guest", "property", { path: "host", select: `firstName lastName displayName profileImage ${HOST_NAME_FIELDS}` }]);

  // 10. Block dates if instantly confirmed
  if (booking.status === "confirmed") {
    await Property.findByIdAndUpdate(propertyId, {
      $push: {
        blockedDates: {
          start: checkInDate,
          end: checkOutDate,
          reason: "booked",
          bookingId: booking._id,
          unitIndex: booking.unitIndex,
        },
      },
    });

    // Push instant-book confirmations straight to the host's connected
    // Google/Outlook calendar, same as a request-to-book approval does.
    pushBookingToHostCalendars(booking, property).catch((err) =>
      console.error(`Calendar push failed for booking ${booking._id}:`, err.message)
    );
  }

  // Guest+host notifications (in-app, email, SMS) now fire from
  // routes/paymentsWebhook.js once checkout actually completes --
  // moved out of here so a request that never gets paid for doesn't
  // notify anyone about it. See utils/bookingNotifications.js.

  return res.status(201).json({ ...booking.toJSON(), host: publicHost(booking.host) });
}

router.post(
  "/",
  auth,
  (req, res, next) => {
    uploadPdf.single("licensePdf")(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        return res.status(400).json({ error: `Upload error: ${err.message}` });
      } else if (err) {
        return res.status(400).json({ error: err.message });
      }
      next();
    });
  },
  async (req, res) => {
    const extras = JSON.parse(req.body.extras || "[]");
    const { propertyId, checkIn, checkOut, guests, pricingUnit, activity, agreedToTerms } = req.body;
    const guestId = req.user.id;

    const { reason, error: reasonError } = readBookingReason(req.body.reason);
    if (reasonError) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: reasonError });
    }

    // 1. Find property
    const property = await Property.findOne({ _id: propertyId }).populate(
      "host"
    );

    if (!property) {
      return res
        .status(404)
        .json({ error: "Property not found or unavailable" });
    }
    if (ENQUIRY_ONLY_TYPES.includes(property.listingType)) {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).json({ error: ENQUIRY_ONLY_ERROR });
    }

    // If the host has set listing-specific terms, the customer must have
    // agreed to them (checkbox ticked in the post-click terms gate on the
    // frontend) before the booking can be created at all. If the listing
    // has no terms, this is skipped entirely -- agreedToTerms won't even be
    // sent by the frontend in that case.
    if (property.listingTerms?.trim() && agreedToTerms !== "true") {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
      return res.status(400).json({
        error: "You must agree to the host's listing terms before booking.",
      });
    }

    // ✅ CATEGORY CHECK BEFORE ANY PDF UPLOAD
    if (req.file && property.category === "Medical Rooms") {
      // delete uploaded temp file
      if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);

      return res.status(400).json({
        error: "License PDF is only allowed for Medical Rooms properties",
      });
    }

    // 2. Upload PDF to R2 (ONLY if allowed)
    let licensePdfUrl = null;

    if (req.file && property.category === "Medical Rooms") {
      try {
        const result = await uploadToR2(req.file.path, req.file.filename, req.file.mimetype);
        licensePdfUrl = result.location;
      } catch (uploadErr) {
        if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
        return res.status(500).json({ error: "Failed to upload license PDF" });
      }
    }

    try {
      const result = await createBooking({
        guestId,
        propertyId,
        checkIn,
        checkOut,
        guests,
        pricingUnit,
        extras,
        licensePdfUrl,
        reason,
        activity,
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      if (req.file && fs.existsSync(req.file.path))
        fs.unlinkSync(req.file.path);
      console.error("Booking creation failed:", err.message, err.stack);
      return res.status(500).json({ error: err.message });
    }
  }
);

// Recurring / Multiple Dates: every date is checked before any is saved, so a
// guest never ends up with only some of their dates booked. The bookings
// share a groupId and are paid for together (POST /group/:groupId/payment-
// intent in routes/paymentsV2.js).
// e.g. Mon-Fri for most of a year.
const MAX_SERIES_DATES = 200;
const seriesDateLabel = (date) =>
  new Date(date).toLocaleString("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/London",
  });

router.post("/group", auth, async (req, res) => {
  const { propertyId, dates, guests, pricingUnit, activity, agreedToTerms, recurrence } = req.body;
  const guestId = req.user.id;
  const { reason, error: reasonError } = readBookingReason(req.body.reason);
  if (reasonError) return res.status(400).json({ error: reasonError });

  if (!Array.isArray(dates) || dates.length < 2 || dates.length > MAX_SERIES_DATES) {
    return res.status(400).json({ error: `A series needs between 2 and ${MAX_SERIES_DATES} dates.` });
  }
  const ranges = dates
    .map((d) => ({ checkIn: new Date(d?.checkIn), checkOut: new Date(d?.checkOut) }))
    .sort((a, b) => a.checkIn - b.checkIn);
  if (ranges.some((r) => isNaN(r.checkIn) || isNaN(r.checkOut))) {
    return res.status(400).json({ error: "Invalid date format" });
  }
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i].checkIn < ranges[i - 1].checkOut) {
      return res.status(400).json({ error: `${seriesDateLabel(ranges[i].checkIn)} overlaps another date in this series.` });
    }
  }

  let groupId;
  try {
    const property = await Property.findById(propertyId).select("listingTerms availability");
    if (!property) return res.status(404).json({ error: "Property not found or unavailable" });
    if (property.listingTerms?.trim() && String(agreedToTerms) !== "true") {
      return res.status(400).json({ error: "You must agree to the host's listing terms before booking." });
    }

    // A recurring booking also sends its pattern: the dates must be exactly
    // the days that pattern books (the same logic the booking form uses).
    if (recurrence) {
      const expected = recurringDays({ ...recurrence, openDays: property.availability?.openDays || [] });
      const sent = ranges.map((range) => ukDay(range.checkIn));
      if (expected.length !== sent.length || expected.some((day, i) => day !== sent[i])) {
        return res.status(400).json({ error: "These dates don't match the recurring pattern. Please refresh the page and try again." });
      }
    }

    groupId = randomUUID();
    const result = await createSeries({ guestId, propertyId, guests, pricingUnit, activity, extras: [], reason }, ranges, groupId);
    if (result.error) return res.status(result.status).json(result.error);
    res.status(201).json({ groupId, bookings: result.bookings });
  } catch (err) {
    if (groupId) await cancelUnpaidBookings({ groupId }).catch(() => {});
    console.error("Series booking failed:", err.message, err.stack);
    res.status(500).json({ error: "Could not create these bookings" });
  }
});

// Whole weeks of one weekly performance slot. The dates and prices come from
// the listing, never from the request; paid together like any series.
router.post("/weekly-slot", auth, async (req, res) => {
  const { propertyId, slot, startDate, weeks, guests, agreedToTerms } = req.body;
  const { reason, error: reasonError } = readBookingReason(req.body.reason);
  if (reasonError) return res.status(400).json({ error: reasonError });

  let groupId;
  try {
    const property = await Property.findById(propertyId).select("listingTerms pricing");
    if (!property) return res.status(404).json({ error: "Property not found or unavailable" });
    if (property.listingTerms?.trim() && String(agreedToTerms) !== "true") {
      return res.status(400).json({ error: "You must agree to the host's listing terms before booking." });
    }
    const { ranges, prices, tax, error } = slotBookings(property.pricing, { slot, startDate, weeks });
    if (error) return res.status(400).json({ error });
    if (ranges[0].checkIn < new Date()) return res.status(400).json({ error: "Cannot book in the past" });

    groupId = randomUUID();
    const result = await createSeries(
      { guestId: req.user.id, propertyId, guests, pricingUnit: "slot", extras: [], reason },
      ranges,
      groupId,
      (index) => ({ slot: { name: slot, price: prices[index], tax } })
    );
    if (result.error) return res.status(result.status).json(result.error);
    res.status(201).json({ groupId, bookings: result.bookings });
  } catch (err) {
    if (groupId) await cancelUnpaidBookings({ groupId }).catch(() => {});
    console.error("Weekly slot booking failed:", err.message, err.stack);
    res.status(500).json({ error: "Could not create these bookings" });
  }
});

// Checks every range before saving any, then saves them all under groupId.
// `rangeExtra(index)` adds per-booking fields (a lease's month number).
// Returns { bookings } or { status, error }.
async function createSeries(base, ranges, groupId, rangeExtra = () => ({})) {
  const failed = (range, result) => ({
    status: result.status,
    error: { error: `${seriesDateLabel(range.checkIn)}: ${result.body.error}`, failedDate: range.checkIn },
  });

  for (const [index, range] of ranges.entries()) {
    const result = await createBooking({ ...base, ...range, ...rangeExtra(index), dryRun: true });
    if (result.status >= 400) return failed(range, result);
  }

  const bookings = [];
  for (const [index, range] of ranges.entries()) {
    const result = await createBooking({ ...base, ...range, ...rangeExtra(index), groupId });
    if (result.status >= 400) {
      // Someone took this date between the check and now -- undo the rest.
      await cancelUnpaidBookings({ groupId });
      return failed(range, result);
    }
    bookings.push(result.body);
  }
  return { bookings };
}

// The same day `months` months later, or the month's last day if it's shorter
// (a lease from 31 Jan runs to 28/29 Feb, then 31 Mar).
function addMonths(date, months) {
  const d = new Date(date);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1, d.getUTCHours(), d.getUTCMinutes()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return target;
}

// Lease: a listing with a minimum term (Property.pricing.minimumTermMonths)
// is booked for at least that many months and paid month by month -- one
// booking per month, sharing a groupId. Month 1 is paid at checkout (POST
// /group/:groupId/payment-intent); the rest are charged to the saved card
// before each month starts (utils/paymentsV2/lease.js).
router.post("/lease", auth, async (req, res) => {
  const { propertyId, startDate, guests, agreedToTerms } = req.body;
  const months = Number(req.body.months);
  const start = new Date(startDate);
  if (isNaN(start)) return res.status(400).json({ error: "Invalid start date" });
  const { reason, error: reasonError } = readBookingReason(req.body.reason);
  if (reasonError) return res.status(400).json({ error: reasonError });

  let groupId;
  try {
    const property = await Property.findById(propertyId).select("listingTerms pricing.minimumTermMonths");
    if (!property) return res.status(404).json({ error: "Property not found or unavailable" });
    const minimumMonths = property.pricing?.minimumTermMonths;
    if (!(minimumMonths >= 2)) return res.status(400).json({ error: "This space doesn't offer a monthly lease." });
    if (!Number.isInteger(months) || months < minimumMonths || months > PAYMENTS_CONFIG.leaseMaxMonths) {
      return res.status(400).json({ error: `Choose between ${minimumMonths} and ${PAYMENTS_CONFIG.leaseMaxMonths} months.` });
    }
    if (property.listingTerms?.trim() && String(agreedToTerms) !== "true") {
      return res.status(400).json({ error: "You must agree to the host's listing terms before booking." });
    }

    const ranges = Array.from({ length: months }, (_, i) => ({ checkIn: addMonths(start, i), checkOut: addMonths(start, i + 1) }));
    groupId = randomUUID();
    const result = await createSeries(
      { guestId: req.user.id, propertyId, guests, pricingUnit: "month", extras: [], reason },
      ranges,
      groupId,
      (index) => ({ lease: { months, minimumMonths, index: index + 1 } })
    );
    if (result.error) return res.status(result.status).json(result.error);
    res.status(201).json({ groupId, bookings: result.bookings });
  } catch (err) {
    if (groupId) await cancelUnpaidBookings({ groupId }).catch(() => {});
    console.error("Lease booking failed:", err.message, err.stack);
    res.status(500).json({ error: "Could not create this lease" });
  }
});

// GET: Host's bookings
router.get("/host", auth, async (req, res) => {
  try {
    const bookings = await Booking.find({ host: req.user.id })
      .populate("property", "title coverImage listingType parentBuildingTitle")
      .populate("guest", "firstName lastName displayName profileImage")
      .sort({ createdAt: -1 });
    res.json(bookings);
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

// GET: Guest's bookings
router.get("/", auth, async (req, res) => {
  try {
    const bookings = await Booking.find({ guest: req.user.id })
      .populate("property", "title coverImage listingType parentBuildingTitle")
      .populate(publicHostPopulate("firstName lastName displayName profileImage"))
      .sort({ createdAt: -1 });
    res.json(bookings);
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/past", auth, async (req, res) => {
  // const bookings = await Booking.find({
  //   guest: req.user._id,
  //   checkOut: { $gt: new Date() },
  // })
  const bookings = await Booking.find({ guest: req.user._id })
    .populate("property", "title images coverImage location pricing listingType parentBuildingTitle")
    .sort({ checkOut: -1 });

  res.json(bookings);
});

// GET: pending bookings count for the logged-in user (host or guest)
router.get("/pending-count", auth, async (req, res) => {
  try {
    const count = await Booking.countDocuments({
      $or: [{ host: req.user.id }, { guest: req.user.id }],
      status: "pending",
    });
    res.json({ success: true, pendingCount: count });
  } catch (err) {
    console.error("Error fetching pending bookings count:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/:id", auth, async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);

    if (!booking) {
      return res.status(404).json({ message: "Booking not found" });
    }

    // Only the booking's guest, its host, or an admin may read it.
    const isParticipant = [booking.guest, booking.host].some((id) => id?.toString() === req.user.id);
    if (!isParticipant) {
      const requester = await User.findById(req.user.id).select("isAdmin");
      if (!requester?.isAdmin) {
        return res.status(403).json({ error: "Not authorised to view this booking" });
      }
    }

    // The one-click approve/decline token only ever travels by email.
    const { hostActionToken, hostActionTokenExpires, ...safeBooking } = booking.toObject();
    res.json(safeBooking);
  } catch (err) {
    console.error("Fetch booking error:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// The booking with its listing and the host's public name, for the guest's
// confirmation page and calendar file. Only the booking's guest or host;
// returns { booking } or { status, error }.
async function participantBooking(id, userId) {
  const booking = await Booking.findById(id)
    .populate({ path: "property", select: "title slug coverImage location listingType parentBuildingTitle" })
    .populate(publicHostPopulate(""));
  if (!booking) return { status: 404, error: "Booking not found" };
  const isParticipant = [booking.guest, booking.host?._id].some((p) => p?.toString() === userId);
  if (!isParticipant) return { status: 403, error: "Not authorised to view this booking" };
  return { booking };
}

const paymentStatus = (booking) => {
  if (booking.refund?.processedAt) return "refunded";
  if (booking.isPaid) return "paid";
  if (booking.paymentAuthorizedAt) return "authorised";
  return "unpaid";
};

// GET /bookings/:id/confirmation -- the guest's booking confirmation page.
router.get("/:id/confirmation", auth, async (req, res) => {
  try {
    const { booking, status, error } = await participantBooking(req.params.id, req.user.id);
    if (error) return res.status(status).json({ error });
    const property = booking.property;
    res.json({
      _id: booking._id,
      status: booking.status,
      paymentStatus: paymentStatus(booking),
      checkIn: booking.checkIn,
      checkOut: booking.checkOut,
      guests: booking.guests,
      pricingUnit: booking.pricingUnit,
      totalUnits: booking.totalUnits,
      totalPrice: booking.totalPrice,
      totalPence: booking.pricingBreakdown?.totalPence ?? null,
      groupId: booking.groupId,
      property: property && {
        _id: property._id,
        title: listingName(property),
        slug: property.slug,
        coverImage: property.coverImage,
        location: property.location && {
          address: property.location.address,
          city: property.location.city,
          country: property.location.country,
        },
      },
      host: booking.host && { _id: booking.host._id, publicName: booking.host.publicName },
      calendarUrl: `/bookings/${booking._id}/calendar.ics`,
    });
  } catch (err) {
    console.error("Booking confirmation error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// GET /bookings/:id/calendar.ics -- "Add to calendar" for a confirmed booking.
router.get("/:id/calendar.ics", auth, async (req, res) => {
  try {
    const { booking, status, error } = await participantBooking(req.params.id, req.user.id);
    if (error) return res.status(status).json({ error });
    if (!["confirmed", "completed"].includes(booking.status)) {
      return res.status(409).json({ error: "The calendar file is available once the booking is confirmed" });
    }
    const reference = booking._id.toString().slice(-8).toUpperCase();
    res.set("Content-Type", "text/calendar; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="VenCome-Booking-${reference}.ics"`);
    res.send(buildBookingICS(booking, booking.property));
  } catch (err) {
    console.error("Booking calendar error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// Builds a minimal .ics calendar attachment for a confirmed booking --
// Gmail/Outlook/Apple Mail all recognize this and show a native "Add to
// Calendar" prompt on the email itself, no custom link/button needed.
function buildBookingICS(booking, property) {
  const toICSDate = (date) =>
    new Date(date).toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
  const address = property?.location
    ? [property.location.address, property.location.city, property.location.country].filter(Boolean).join(", ")
    : "";
  const escapeText = (text) => String(text || "").replace(/[\\,;]/g, (m) => `\\${m}`).replace(/\n/g, "\\n");

  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//VenCome//Booking//EN",
    "BEGIN:VEVENT",
    `UID:${booking._id}@vencome.com`,
    `DTSTAMP:${toICSDate(new Date())}`,
    `DTSTART:${toICSDate(booking.checkIn)}`,
    `DTEND:${toICSDate(booking.checkOut)}`,
    `SUMMARY:${escapeText(listingName(property) ? `VenCome: ${listingName(property)}` : "VenCome Booking")}`,
    address ? `LOCATION:${escapeText(address)}` : null,
    `DESCRIPTION:${escapeText(`Your confirmed booking on VenCome. View details: https://www.vencome.com/customer/bookings`)}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ]
    .filter(Boolean)
    .join("\r\n");
}

// Shared by PUT /:id/status (authenticated dashboard action) and
// /:id/quick-action (token-based one-click email action, added below) --
// payment capture/release, date blocking, calendar push, socket events, and
// the guest confirmation/decline email, all in one place so the two entry
// points can never drift out of sync. Returns { ok: true, booking } or
// { ok: false, statusCode, error, detail? }.
// paymentHandled skips the Stripe capture/release (a series' later dates,
// whose shared payment the first date already handled); notifyGuest false
// skips the guest email (a series sends one for all its dates).
async function applyBookingDecision(booking, status, io, { paymentHandled = false, notifyGuest = true } = {}) {
  const property = await Property.findById(booking.property);
  if (!property) return { ok: false, statusCode: 404, error: "Property not found" };

  const previousStatus = booking.status;

  // Request to Book authorizes the card but doesn't capture it (see
  // routes/payments.js). Resolve that hold here, before committing the
  // status change, so a failed capture doesn't leave the booking confirmed
  // with no payment behind it.
  const awaitingCapture = Boolean(booking.paymentIntentId) && !booking.isPaid;

  if (status === "confirmed" && awaitingCapture) {
    try {
      if (!paymentHandled) await stripe.paymentIntents.capture(booking.paymentIntentId);
    } catch (captureErr) {
      console.error(`Payment capture failed for booking ${booking._id}:`, captureErr.message);
      return {
        ok: false,
        statusCode: 502,
        error: "Could not charge the guest's card — booking was not confirmed.",
        detail: captureErr.message,
      };
    }

    booking.isPaid = true;
    const releaseDate = new Date(booking.checkOut);
    releaseDate.setHours(releaseDate.getHours() + PAYMENTS_CONFIG.escrowReleaseHours);
    booking.escrowReleaseDate = releaseDate;
    await creditDepositToWallet(booking);

    await Payment.findOneAndUpdate(
      { booking: booking._id },
      { status: "paid", escrowReleaseAt: releaseDate }
    );
  }

  if (status === "declined" && awaitingCapture) {
    try {
      if (!paymentHandled) await stripe.paymentIntents.cancel(booking.paymentIntentId);
    } catch (cancelErr) {
      // Log and continue — the booking should still be declined even if
      // Stripe's hold was already released/expired on their side.
      console.error(`Failed to release payment hold for booking ${booking._id}:`, cancelErr.message);
    }

    await Payment.findOneAndUpdate({ booking: booking._id }, { status: "released" });
  }

  booking.status = status;
  // Single-use -- once a decision is made (through either entry point),
  // the email link must stop working.
  booking.hostActionToken = undefined;
  booking.hostActionTokenExpires = undefined;
  await booking.save();

  if (status === "confirmed") {
    const updateOps = {};

    const alreadyBlocked = property.blockedDates.some(
      (b) => b.bookingId?.toString() === booking._id.toString()
    );

    if (!alreadyBlocked) {
      updateOps.$push = {
        blockedDates: {
          start: booking.checkIn,
          end: booking.checkOut,
          reason: "booked",
          bookingId: booking._id,
          unitIndex: booking.unitIndex,
        },
      };
    }

    if (
      property.bookingSettings.approveFirstFive &&
      property.firstFiveApproved < 5
    ) {
      updateOps.$inc = { firstFiveApproved: 1 };
    }

    if (Object.keys(updateOps).length) {
      await Property.findByIdAndUpdate(booking.property, updateOps);
    }
  }

  // Only confirmed bookings block dates, so only unblock on confirmed → declined
  if (status === "declined" && previousStatus === "confirmed") {
    await Property.findByIdAndUpdate(booking.property, {
      $pull: { blockedDates: { bookingId: booking._id } },
    });
  }

  // Push to the host's connected calendar(s), if any. Never block the
  // booking flow on this -- calendar sync is a convenience, not a
  // requirement.
  if (status === "confirmed") {
    await pushBookingToHostCalendars(booking, property);
  }

  await booking.populate(["guest", "property"]);

  const eventName = status === "confirmed" ? "bookingConfirmed" : "bookingDeclined";
  io.to(`guest_${booking.guest._id}`).emit(eventName, booking);
  io.to(`host_${booking.host.toString()}`).emit(eventName, booking);

  if (!notifyGuest) return { ok: true, booking };

  // Send email to guest on approval or decline
  try {
    const guestUser = await User.findById(booking.guest._id || booking.guest);
    if (guestUser?.email) {
      const guestName = guestUser.displayName || guestUser.firstName || "there";
      const prop = await Property.findById(booking.property._id || booking.property);
      const fullAddress = prop?.location ? [prop.location.address, prop.location.city, prop.location.country].filter(Boolean).join(", ") : "";

      if (status === "confirmed") {
        // Generate invoice PDF
        let invoiceAttachment = null;
        try {
          const invoiceBuffer = await generateInvoicePDF(booking, prop, guestUser, await User.findById(booking.host));
          invoiceAttachment = {
            filename: `VenCome-Invoice-${booking._id.toString().slice(-8).toUpperCase()}.pdf`,
            content: invoiceBuffer,
            contentType: "application/pdf",
          };
        } catch (invoiceErr) {
          console.error("Invoice generation error:", invoiceErr.message);
        }

        const calendarAttachment = {
          filename: "VenCome-Booking.ics",
          // sendEmail base64-encodes via content.toString("base64") -- a
          // plain string's toString() ignores that argument and would send
          // raw unencoded text where SendGrid expects base64. Must be a
          // Buffer, same as the PDF invoice attachment already is.
          content: Buffer.from(buildBookingICS(booking, prop), "utf-8"),
          contentType: "text/calendar",
        };

        const confirmation = await renderEmail("booking_confirmation", {
          firstName: guestName,
          spaceName: prop?.title || "your space",
          details: `<table style="width:100%;border-collapse:collapse;margin:20px 0;background:#F8F6F0;border-radius:8px;padding:16px;">
                <tr><td style="padding:8px 0;color:#666;">Space</td><td style="padding:8px 0;text-align:right;font-weight:700;">${prop?.title || ""}</td></tr>
                ${fullAddress ? `<tr><td style="padding:8px 0;color:#666;">Full Address</td><td style="padding:8px 0;text-align:right;font-weight:700;color:#305CDE;">${fullAddress}</td></tr>` : ""}
                <tr><td style="padding:8px 0;color:#666;">Check-in</td><td style="padding:8px 0;text-align:right;font-weight:700;">${new Date(booking.checkIn).toLocaleDateString()}</td></tr>
                <tr><td style="padding:8px 0;color:#666;">Check-out</td><td style="padding:8px 0;text-align:right;font-weight:700;">${new Date(booking.checkOut).toLocaleDateString()}</td></tr>
                ${openingHoursRows([booking], prop?.availability)}
                ${breakdownRows([booking])}
                <tr><td style="padding:8px 0;color:#666;">Total Paid</td><td style="padding:8px 0;text-align:right;font-weight:700;">£${booking.totalPrice}</td></tr>
              </table>`,
          button: emailBlocks.button("https://www.vencome.com/customer/bookings", "View My Booking"),
        });
        sendEmail({
          to: guestUser.email,
          ...confirmation,
          attachments: [calendarAttachment, ...(invoiceAttachment ? [invoiceAttachment] : [])],
        });

        if (guestUser.phoneNumber && guestUser.isPhoneVerified) {
          sendSMS({
            to: guestUser.phoneNumber,
            body: `VenCome: Your booking at "${prop?.title || "your space"}" is confirmed! Check-in ${new Date(booking.checkIn).toLocaleDateString()}.`,
          }).catch((err) => {
            if (err.code !== "SMS_NOT_CONFIGURED") console.error("Booking-approved SMS to guest failed:", err.message);
          });
        }
      } else if (status === "declined") {
        sendEmail({
          to: guestUser.email,
          subject: "Your booking request was declined",
          html: `
            <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px;">
              <img src="https://vencome.com/VenCome.jpg" alt="VenCome" style="height:40px;margin-bottom:24px;" />
              <h2 style="color:#0A1628;">Booking Not Confirmed</h2>
              <p>Hi ${guestName},</p>
              <p>Unfortunately, the host was unable to confirm your booking request for <strong>${prop?.title || "the space"}</strong>.</p>
              <p>You have not been charged. If a payment was captured, a full refund will be processed within 5-10 business days.</p>
              <a href="https://www.vencome.com/search" style="display:inline-block;padding:14px 28px;background:#0A1628;color:#fff;text-decoration:none;border-radius:10px;font-weight:700;">Find Another Space</a>
              <p style="margin-top:24px;color:#6B7280;font-size:13px;">The VenCome Team</p>
            </div>
          `,
        });
      }
    }
  } catch (emailErr) {
    console.error("Approval email error:", emailErr.message);
  }

  return { ok: true, booking };
}

// A series (bookings sharing a groupId) is approved or declined as one: its
// dates share one card payment, captured or released once, and the guest
// gets one email listing every date.
async function applyDecision(booking, status, io) {
  if (!booking.groupId) return applyBookingDecision(booking, status, io);

  const series = await Booking.find({ groupId: booking.groupId, status: booking.status }).sort({ checkIn: 1 });
  let first;
  for (const [index, item] of series.entries()) {
    // Only the first can fail (on the payment); the rest don't touch Stripe.
    const result = await applyBookingDecision(item, status, io, { paymentHandled: index > 0, notifyGuest: false });
    if (!result.ok) return result;
    if (index === 0) first = result.booking;
  }

  const [property, guestUser] = await Promise.all([
    Property.findById(booking.property?._id || booking.property).select("title location availability listingType parentBuildingTitle"),
    User.findById(booking.guest?._id || booking.guest).select("email firstName displayName"),
  ]);
  sendSeriesDecisionEmail(series, property, guestUser, status).catch((err) =>
    console.error("Series decision email failed:", err.message)
  );
  return { ok: true, booking: first };
}

// PUT: Host approve/decline
router.put("/:id/status", auth, async (req, res) => {
  const { status } = req.body;

  try {
    const booking = await Booking.findOne({
      _id: req.params.id,
      host: req.user.id,
    });
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    if (!["confirmed", "declined"].includes(status)) {
      return res.status(400).json({ error: "Invalid status" });
    }

    const result = await applyDecision(booking, status, req.app.get("io"));
    if (!result.ok) {
      return res
        .status(result.statusCode)
        .json({ error: result.error, ...(result.detail && { detail: result.detail }) });
    }

    res.json(result.booking);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Server error" });
  }
});

// Minimal branded HTML page used by the token-based quick-action routes
// below -- these are opened straight from an email, so they can't reuse the
// React client (no auth session to render the dashboard).
function quickActionPage({ title, body }) {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — VenCome</title>
</head>
<body style="font-family: Arial, sans-serif; background: #F8F6F0; margin: 0; padding: 40px 20px;">
  <div style="max-width: 480px; margin: 0 auto; background: #fff; border-radius: 12px; padding: 32px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); text-align: center;">
    <img src="https://www.vencome.com/logo-blue.png" alt="VenCome" style="max-width: 130px; margin-bottom: 24px;">
    <h1 style="color: #0A1628; font-size: 20px; margin: 0 0 12px;">${title}</h1>
    <div style="color: #333; font-size: 15px; line-height: 1.6;">${body}</div>
    <p style="margin-top: 28px;"><a href="https://www.vencome.com/dashboard/bookings" style="color: #305CDE; font-weight: 600; text-decoration: none;">Go to your dashboard</a></p>
  </div>
</body>
</html>`;
}

// GET: one-click email action landing page. Renders a confirmation screen
// with a real button (which POSTs) rather than performing the action on
// GET itself, so an email client's link-prefetch/security scanner can't
// silently approve or decline a booking just by following the link.
router.get("/:id/quick-action", async (req, res) => {
  const { token, action } = req.query;
  const label = action === "confirmed" ? "Approve" : action === "declined" ? "Decline" : null;

  res.set("Content-Type", "text/html");

  try {
    if (!token || !label) {
      return res.status(400).send(quickActionPage({
        title: "Invalid link",
        body: "This link is missing or has an invalid action.",
      }));
    }

    const booking = await Booking.findById(req.params.id).populate("property");
    if (!booking || !booking.hostActionToken || booking.hostActionToken !== token) {
      return res.status(404).send(quickActionPage({
        title: "Link not found",
        body: "This booking link is invalid or has already been used.",
      }));
    }
    if (booking.hostActionTokenExpires && booking.hostActionTokenExpires < new Date()) {
      return res.status(410).send(quickActionPage({
        title: "Link expired",
        body: "This link has expired. Please log in to your VenCome dashboard to respond to this booking.",
      }));
    }
    if (booking.status !== "pending") {
      return res.send(quickActionPage({
        title: "Already handled",
        body: `This booking has already been ${booking.status}.`,
      }));
    }

    res.send(quickActionPage({
      title: `${label} this booking?`,
      body: `
        <p>${listingName(booking.property) || "This space"}<br>
        ${new Date(booking.checkIn).toLocaleDateString()} – ${new Date(booking.checkOut).toLocaleDateString()}</p>
        ${booking.reason ? `<p>Reason for booking: ${escapeHtml(booking.reason)}</p>` : ""}
        <form method="POST" action="/api/bookings/${booking._id}/quick-action">
          <input type="hidden" name="token" value="${token}">
          <input type="hidden" name="action" value="${action}">
          <button type="submit" style="margin-top: 12px; padding: 14px 32px; background: ${action === "confirmed" ? "#16A34A" : "#DC2626"}; color: #fff; border: none; border-radius: 8px; font-size: 15px; font-weight: 700; cursor: pointer;">
            Yes, ${label.toLowerCase()} booking
          </button>
        </form>
      `,
    }));
  } catch (err) {
    console.error("Quick-action GET error:", err);
    res.status(500).send(quickActionPage({
      title: "Something went wrong",
      body: "Please try again or log in to your dashboard.",
    }));
  }
});

// POST: actually performs the approve/decline from the confirmation page
// above. Same token checks as the GET above, repeated -- the GET only ever
// rendered a form, it never validated on the caller's behalf.
router.post("/:id/quick-action", express.urlencoded({ extended: false }), async (req, res) => {
  const { token, action } = req.body;
  const status = action === "confirmed" ? "confirmed" : action === "declined" ? "declined" : null;

  res.set("Content-Type", "text/html");

  try {
    if (!token || !status) {
      return res.status(400).send(quickActionPage({
        title: "Invalid request",
        body: "This action is invalid.",
      }));
    }

    const booking = await Booking.findById(req.params.id);
    if (!booking || !booking.hostActionToken || booking.hostActionToken !== token) {
      return res.status(404).send(quickActionPage({
        title: "Link not found",
        body: "This booking link is invalid or has already been used.",
      }));
    }
    if (booking.hostActionTokenExpires && booking.hostActionTokenExpires < new Date()) {
      return res.status(410).send(quickActionPage({
        title: "Link expired",
        body: "This link has expired. Please log in to your VenCome dashboard to respond to this booking.",
      }));
    }
    if (booking.status !== "pending") {
      return res.send(quickActionPage({
        title: "Already handled",
        body: `This booking has already been ${booking.status}.`,
      }));
    }

    const result = await applyDecision(booking, status, req.app.get("io"));
    if (!result.ok) {
      return res.status(result.statusCode).send(quickActionPage({
        title: "Something went wrong",
        body: result.error,
      }));
    }

    res.send(quickActionPage({
      title: status === "confirmed" ? "Booking approved ✓" : "Booking declined",
      body:
        status === "confirmed"
          ? "The guest has been notified and charged. You can view full details on your dashboard."
          : "The guest has been notified. You can view full details on your dashboard.",
    }));
  } catch (err) {
    console.error("Quick-action POST error:", err);
    res.status(500).send(quickActionPage({
      title: "Something went wrong",
      body: "Please try again or log in to your dashboard.",
    }));
  }
});

// ─── Refund policy helper ─────────────────────────────────────────────────────
// Single platform-wide policy (client-confirmed, latest version -- supersedes
// both the old host-selectable moderate/strict/flexible/non-refundable tiers
// and the earlier "Aug 8" 72h/120h version. Property.bookingSettings.refundPolicy
// is no longer read here):
//   48h or more before check-in: 100% refund
//   more than 24h, under 48h: 75% refund (host keeps 25%)
//   more than 23h, up to 24h: 50% refund (host keeps 50%)
//   23h or less: 0% refund (host keeps 100%)
// `policy` param kept (unused) so call sites don't need to change.
function getRefundPolicy(policy, checkIn) {
  const now = new Date();
  const checkInDate = new Date(checkIn);
  const hoursUntilCheckIn = (checkInDate - now) / (1000 * 60 * 60);

  // Tiers live in config/payments.js (cancellationTiers), not here.
  const { refundPercent, reason } = getRefundTier(hoursUntilCheckIn);
  return { refundPercent, reason };
}

// Neither guest nor host can cancel a confirmed lease month inside its minimum term
// online -- VenCome ends the lease (routes/adminLeases.js). A lease still
// awaiting the host, or months past the minimum, cancel as normal.
const inLeaseMinimumTerm = (booking) =>
  Boolean(booking.lease?.securedAt) && booking.status === "confirmed" && booking.lease.index <= booking.lease.minimumMonths;
const LEASE_CANCEL_BLOCKED = {
  error: "This month is inside the lease's minimum term, so it can't be cancelled online. Please contact VenCome and we'll help.",
  contactSupport: true,
};

// ─── Cancel booking ───────────────────────────────────────────────────────────
// DELETE /bookings/:id/cancel
// Accessible by: guest (own booking) or host (their property's booking)
// GET /bookings/:id/cancel-preview -- what cancelling right now would refund,
// so the guest sees the amount before confirming. Read-only; uses exactly the
// same tier and host-cancels-in-full rules as the cancel route below.
router.get("/:id/cancel-preview", auth, async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id).populate("property");
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    const isGuest = booking.guest.toString() === req.user.id;
    const isHost = booking.host.toString() === req.user.id;
    if (!isGuest && !isHost) return res.status(403).json({ error: "Not authorised to view this booking" });
    if (["cancelled", "completed"].includes(booking.status)) {
      return res.status(400).json({ error: `Booking is already ${booking.status}` });
    }
    if (inLeaseMinimumTerm(booking)) return res.status(403).json(LEASE_CANCEL_BLOCKED);
    if (new Date(booking.checkOut) < new Date()) {
      return res.status(400).json({ error: "This booking has already ended and can no longer be cancelled." });
    }

    if (!booking.isPaid) {
      const awaitingCapture = Boolean(booking.paymentIntentId);
      return res.json({
        charged: false,
        percent: 0,
        refundAmount: 0,
        reason: awaitingCapture
          ? "Your card hasn't been charged, so nothing needs refunding — the authorisation will simply be released."
          : "No payment has been taken for this booking.",
      });
    }

    let { refundPercent, reason } = getRefundPolicy(booking.property?.bookingSettings?.refundPolicy, booking.checkIn);
    if (isHost && refundPercent < 100) {
      refundPercent = 100;
      reason = "Host-initiated cancellation — full refund";
    }
    const paid = booking.payment?.amountPence ? booking.payment.amountPence / 100 : booking.totalPrice;
    res.json({ charged: true, percent: refundPercent, refundAmount: Math.round(paid * refundPercent) / 100, reason });
  } catch (err) {
    console.error("Cancel preview error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/:id/cancel", auth, async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id).populate("property");

    if (!booking) {
      return res.status(404).json({ error: "Booking not found" });
    }

    const isGuest = booking.guest.toString() === req.user.id;
    const isHost = booking.host.toString() === req.user.id;

    if (!isGuest && !isHost) {
      return res
        .status(403)
        .json({ error: "Not authorised to cancel this booking" });
    }

    if (["cancelled", "completed"].includes(booking.status)) {
      return res
        .status(400)
        .json({ error: `Booking is already ${booking.status}` });
    }

    if (inLeaseMinimumTerm(booking)) return res.status(403).json(LEASE_CANCEL_BLOCKED);

    // Once the stay is over there's nothing left to cancel or refund by tier
    // (the booking only flips to "completed" at the next midnight run).
    if (new Date(booking.checkOut) < new Date()) {
      return res.status(400).json({ error: "This booking has already ended and can no longer be cancelled." });
    }

    const cancelledBy = isHost ? "host" : "guest";

    // ── Refund logic ──────────────────────────────────────────────────────────
    let refundAmount = 0;
    let refundPercent = 0;
    let refundReason = "No payment on record";
    let stripeRefund = null;

    // Request to Book bookings only authorize the card until the host
    // approves (see routes/payments.js / routes/bookings.js PUT /:id/status).
    // If no capture ever happened, there's nothing to refund — just release
    // the hold so the guest's bank shows no charge at all.
    const awaitingCapture = Boolean(booking.paymentIntentId) && !booking.isPaid;

    if (awaitingCapture) {
      try {
        await stripe.paymentIntents.cancel(booking.paymentIntentId);
      } catch (cancelErr) {
        console.error(`Failed to release payment hold for booking ${booking._id}:`, cancelErr.message);
      }
      await Payment.findOneAndUpdate({ booking: booking._id }, { status: "released" });
      refundPercent = 0;
      refundReason = "Booking was never charged — card authorization released";
    } else {

    const refundPolicy =
      booking.property?.bookingSettings?.refundPolicy || "non-refundable";
    const { refundPercent: pct, reason } = getRefundPolicy(
      refundPolicy,
      booking.checkIn
    );

    refundPercent = pct;
    refundReason = reason;

    // Hosts who cancel always give a full refund to the guest
    if (isHost && pct < 100) {
      refundPercent = 100;
      refundReason = "Host-initiated cancellation — full refund issued";
    }

    if (booking.payment?.chargeId) {
      // Payments v2 booking: integer-pence refund, host share reversed if paid out.
      try {
        const v2Refund = await refundBookingPayment(booking, refundPercent, "cancel");
        stripeRefund = v2Refund.stripeRefund;
        refundAmount = v2Refund.refundPence;
      } catch (stripeErr) {
        console.error("Stripe refund failed:", stripeErr.message);
        return res.status(502).json({
          error: "Cancellation recorded but Stripe refund failed",
          detail: stripeErr.message,
        });
      }
    } else if (
      booking.paymentIntentId &&
      booking.totalPrice > 0 &&
      refundPercent > 0
    ) {
      refundAmount = Math.round(
        ((booking.totalPrice * refundPercent) / 100) * 100
      ); // in cents

      try {
        stripeRefund = await stripe.refunds.create({
          payment_intent: booking.paymentIntentId,
          amount: refundAmount, // partial or full
          reason: "requested_by_customer",
          metadata: {
            bookingId: booking._id.toString(),
            cancelledBy,
            policy: refundPolicy,
          },
        });
      } catch (stripeErr) {
        console.error("Stripe refund failed:", stripeErr.message);
        return res.status(502).json({
          error: "Cancellation recorded but Stripe refund failed",
          detail: stripeErr.message,
        });
      }
    }

    } // end awaitingCapture / normal-refund branch

    // Deposit always fully refunds on a pre-checkin cancellation, regardless
    // of whichever rent-refund tier applied above (the deposit isn't rent --
    // there's nothing to claim against since no stay ever happened).
    try {
      await refundDeposit(booking);
    } catch (depositRefundErr) {
      console.error(`Deposit refund failed for booking ${booking._id}:`, depositRefundErr.message);
    }

    // Payments v2 deposit: drop a scheduled/held one, refund a charged one.
    // A series has one deposit (on its first booking) covering every date:
    // it stays while any other date is still booked, and goes back as soon
    // as none is.
    try {
      if (!booking.groupId) {
        await cancelV2Deposit(booking);
      } else {
        const stillBooked = await Booking.exists({
          groupId: booking.groupId,
          _id: { $ne: booking._id },
          status: { $in: ["pending", "confirmed"] },
        });
        if (!stillBooked) {
          const holder = await Booking.findOne({ groupId: booking.groupId, "depositHold.coversUntil": { $exists: true } });
          if (holder) await cancelV2Deposit(holder);
        }
      }
    } catch (v2DepositErr) {
      console.error(`Deposit cancellation failed for booking ${booking._id}:`, v2DepositErr.message);
    }

    // ── Update booking ────────────────────────────────────────────────────────
    booking.status = "cancelled";
    booking.cancelledBy = cancelledBy;
    booking.cancelledAt = new Date();
    booking.refund = {
      percent: refundPercent,
      amount: refundAmount / 100, // back to £/$/€
      reason: refundReason,
      stripeRefundId: stripeRefund?.id || null,
      processedAt: stripeRefund ? new Date() : null,
    };
    await booking.save();

    // A series still awaiting host approval shares one card authorisation,
    // which can't be partly released -- releasing it above cancels the
    // series' other dates too.
    if (booking.groupId && awaitingCapture) {
      const siblings = await Booking.find({
        groupId: booking.groupId,
        _id: { $ne: booking._id },
        status: { $in: ["pending", "confirmed"] },
      });
      const siblingIds = siblings.map((sibling) => sibling._id);
      await Booking.updateMany(
        { _id: { $in: siblingIds } },
        {
          $set: {
            status: "cancelled",
            cancelledBy,
            cancelledAt: new Date(),
            refund: { percent: 0, amount: 0, reason: refundReason, stripeRefundId: null, processedAt: null },
          },
        }
      );
      await Payment.updateMany({ booking: { $in: siblingIds } }, { status: "released" });
      await Property.findByIdAndUpdate(booking.property._id, {
        $pull: { blockedDates: { bookingId: { $in: siblingIds } } },
      });
    }

    // ── Unblock dates on property ─────────────────────────────────────────────
    await Property.findByIdAndUpdate(booking.property._id, {
      $pull: { blockedDates: { bookingId: booking._id } },
    });

    // ── Remove any pushed calendar events ──────────────────────────────────────
    if (booking.googleCalendarEventId || booking.outlookCalendarEventId) {
      const hostUser = await User.findById(booking.host).select("googleCalendar outlookCalendar");

      if (booking.googleCalendarEventId && hostUser?.googleCalendar?.connected) {
        try {
          await googleCalendar.deleteEvent(hostUser.googleCalendar.refreshToken, booking.googleCalendarEventId);
        } catch (calErr) {
          console.error(`Google Calendar delete failed for booking ${booking._id}:`, calErr.message);
        }
      }

      if (booking.outlookCalendarEventId && hostUser?.outlookCalendar?.connected) {
        try {
          await outlookCalendar.deleteEvent(hostUser.outlookCalendar.refreshToken, booking.outlookCalendarEventId);
        } catch (calErr) {
          console.error(`Outlook delete failed for booking ${booking._id}:`, calErr.message);
        }
      }
    }

    // ── Notify the other party via socket ─────────────────────────────────────
    const notifyUserId = isHost ? booking.guest : booking.host;
    req.app.get("io").to(`guest_${notifyUserId}`).emit("bookingCancelled", {
      bookingId: booking._id,
      cancelledBy,
      refundAmount: booking.refund.amount,
      refundPercent,
    });

    // ── Email both parties (best effort -- never blocks the cancellation) ─────
    (async () => {
      const [guestUser, hostUser] = await Promise.all([
        User.findById(booking.guest).select("email firstName displayName"),
        User.findById(booking.host).select("email firstName displayName"),
      ]);
      const title = listingName(booking.property) || "the space";
      const when = new Date(booking.checkIn).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
      const nameOf = (u) => u?.displayName || u?.firstName || "there";
      const refundLine =
        booking.refund.amount > 0
          ? `A refund of £${booking.refund.amount.toFixed(2)} (${refundPercent}%) has been issued to the original payment method.`
          : "No payment was taken for this booking, so there is nothing to refund.";

      if (guestUser?.email) {
        const email = await renderEmail("cancellation_guest", {
          firstName: nameOf(guestUser),
          whoCancelled: cancelledBy === "host" ? "The host cancelled" : "You cancelled",
          spaceName: title,
          date: when,
          refundLine,
        });
        sendEmail({ to: guestUser.email, ...email }).catch((err) => console.error("Cancellation email (guest) failed:", err.message));
      }
      if (hostUser?.email) {
        const email = await renderEmail("cancellation_host", {
          firstName: nameOf(hostUser),
          whoCancelled: cancelledBy === "host" ? "You cancelled" : "The guest cancelled",
          spaceName: title,
          date: when,
        });
        sendEmail({ to: hostUser.email, ...email }).catch((err) => console.error("Cancellation email (host) failed:", err.message));
      }
    })().catch((err) => console.error("Cancellation emails failed:", err.message));

    return res.json({
      message: "Booking cancelled successfully",
      booking,
      refund: booking.refund,
    });
  } catch (err) {
    console.error("Cancellation error:", err);
    return res.status(500).json({ error: "Failed to cancel booking" });
  }
});

// ─── Deposit: clean refund ────────────────────────────────────────────────────
// POST /bookings/:id/deposit/refund -- host triggers a full deposit refund
// (the "Refund deposit" button on a completed booking).
router.post("/:id/deposit/refund", auth, async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.host.toString() !== req.user.id) {
      return res.status(403).json({ error: "Only the host can refund this deposit" });
    }
    if (booking.deposit?.status !== "charged") {
      return res.status(400).json({ error: `Deposit is not in a refundable state (status: ${booking.deposit?.status || "none"})` });
    }

    await refundDeposit(booking);
    await booking.save();

    res.json({ success: true, deposit: booking.deposit });
  } catch (err) {
    console.error("Deposit refund error:", err);
    res.status(500).json({ error: "Failed to refund deposit", detail: err.message });
  }
});

// ─── Deposit: file a damage claim ─────────────────────────────────────────────
// POST /bookings/:id/deposit/claim -- host files a claim instead of refunding.
// Opens a 48h window for the guest to dispute before it auto-settles (see the
// auto-release cron in utils/depositAutoRelease.js).
router.post("/:id/deposit/claim", auth, async (req, res) => {
  try {
    const { amount, reason, photoUrls } = req.body;
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.host.toString() !== req.user.id) {
      return res.status(403).json({ error: "Only the host can file a claim on this deposit" });
    }
    if (booking.deposit?.status !== "charged") {
      return res.status(400).json({ error: `Deposit is not in a claimable state (status: ${booking.deposit?.status || "none"})` });
    }
    const claimAmount = Number(amount);
    if (!claimAmount || claimAmount <= 0 || claimAmount > booking.deposit.amount) {
      return res.status(400).json({ error: `Claim amount must be between 0 and the deposit amount (£${booking.deposit.amount})` });
    }
    if (!reason || !Array.isArray(photoUrls) || photoUrls.length === 0) {
      return res.status(400).json({ error: "A reason and at least one photo are required" });
    }

    const disputeDeadline = new Date();
    disputeDeadline.setHours(disputeDeadline.getHours() + 48);

    booking.deposit.status = claimAmount >= booking.deposit.amount ? "claimed" : "partially_claimed";
    booking.deposit.claim = {
      amount: claimAmount,
      reason,
      photoUrls,
      filedAt: new Date(),
      disputeDeadline,
      disputeStatus: "none",
    };
    await booking.save();

    res.json({ success: true, deposit: booking.deposit });
  } catch (err) {
    console.error("Deposit claim error:", err);
    res.status(500).json({ error: "Failed to file claim", detail: err.message });
  }
});

// ─── Deposit: guest disputes a filed claim ────────────────────────────────────
// POST /bookings/:id/deposit/claim/dispute -- within the 48h window. Freezes
// the claim for manual admin review instead of letting it auto-settle.
router.post("/:id/deposit/claim/dispute", auth, async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking) return res.status(404).json({ error: "Booking not found" });
    if (booking.guest.toString() !== req.user.id) {
      return res.status(403).json({ error: "Only the guest can dispute this claim" });
    }
    const claim = booking.deposit?.claim;
    if (!claim?.filedAt) {
      return res.status(400).json({ error: "No claim has been filed on this deposit" });
    }
    if (claim.disputeStatus !== "none") {
      return res.status(400).json({ error: `Claim is already ${claim.disputeStatus}` });
    }
    if (new Date() > new Date(claim.disputeDeadline)) {
      return res.status(400).json({ error: "The 48-hour dispute window has passed" });
    }

    booking.deposit.claim.disputeStatus = "disputed";
    await booking.save();

    res.json({ success: true, deposit: booking.deposit });
  } catch (err) {
    console.error("Deposit dispute error:", err);
    res.status(500).json({ error: "Failed to dispute claim", detail: err.message });
  }
});

// ====================== MULTER SETUP ======================

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = "uploads/temp/";
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + "-" + file.originalname);
  },
});

const uploadLease = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
  fileFilter: (req, file, cb) => {
    const allowedMimeTypes = [
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ];

    if (!allowedMimeTypes.includes(file.mimetype)) {
      return cb(new Error("Only PDF, DOC, and DOCX files are allowed!"), false);
    }
    cb(null, true);
  },
});

// ====================== HELPERS ======================

/**
 * Clean up temporary files
 */
const cleanupTempFiles = (files) => {
  files?.forEach((file) => {
    if (fs.existsSync(file.path)) {
      try {
        fs.unlinkSync(file.path);
      } catch (e) {
        console.error("Error deleting temp file:", e);
      }
    }
  });
};

/**
 * Upload file to R2 storage
 * Assumes you have uploadToR2 function from your R2 config
 */
const uploadFileToR2 = async (
  filePath,
  fileName,
  contentType
) => {
  try {
    // Private storage: the booking keeps a private key, never a public link.
    return await privateFiles.savePrivate(filePath, "lease-agreements", fileName, contentType);
  } catch (error) {
    console.error(`Error uploading ${fileName} to R2:`, error);
    throw error;
  }
};

/**
 * Delete file from R2 storage
 */
const deleteFileFromR2 = async (fileUrl) => {
  try {
    if (!fileUrl) return;
    if (privateFiles.isPrivate(fileUrl)) return await privateFiles.deletePrivate(fileUrl);
    const fileName = fileUrl.split("/").pop();
    await uploadToR2.deleteFromR2(fileName);
  } catch (error) {
    console.error(`Error deleting ${fileUrl} from R2:`, error);
  }
};

// ====================== ROUTES ======================

/**
 * ✅ Upload lease agreement for a booking
 * POST /bookings/upload-lease
 * Used by HOST when opening booking details modal
 */
router.post(
  "/upload-lease",
  auth,
  uploadLease.single("leaseFile"),
  async (req, res) => {
    try {
      const { bookingId } = req.body;
      const userId = req.user.id;

      // ── Validate required fields ──
      if (!bookingId || !req.file) {
        cleanupTempFiles([req.file]);
        return res.status(400).json({
          error: "Missing required fields: bookingId and leaseFile",
        });
      }

      // ── Fetch booking ──
      const booking = await Booking.findById(bookingId).populate("property");
      if (!booking) {
        cleanupTempFiles([req.file]);
        return res.status(404).json({ error: "Booking not found" });
      }

      // ── Verify user is the host ──
      const property = await Property.findById(booking.property._id);
      if (!property || property.host.toString() !== userId) {
        cleanupTempFiles([req.file]);
        return res.status(403).json({
          error: "You are not authorized to upload a lease for this booking",
        });
      }

      // ── Delete old lease if exists ──
      if (booking.leaseUrl) {
        await deleteFileFromR2(booking.leaseUrl);
      }

      // ── Upload new lease to R2 ──
      let leaseUrl;
      try {
        const fileName = `${bookingId}-${req.file.filename}`;
        leaseUrl = await uploadFileToR2(req.file.path, fileName, req.file.mimetype);
      } catch (uploadError) {
        console.error("Error uploading lease to R2:", uploadError);
        cleanupTempFiles([req.file]);
        return res.status(500).json({
          error: "Failed to upload lease agreement",
          details: uploadError.message,
        });
      }

      // ── Update booking with lease URL ──
      booking.leaseUrl = leaseUrl;
      const updatedBooking = await booking.save();

      // ── Cleanup temp file ──
      cleanupTempFiles([req.file]);

      res.status(200).json({
        success: true,
        message: "Lease agreement uploaded successfully",
        leaseUrl: updatedBooking.leaseUrl,
      });
    } catch (err) {
      console.error("Error uploading lease:", err);
      cleanupTempFiles([req.file]);
      res.status(500).json({
        error: "Server error",
        details: err.message,
      });
    }
  }
);

/**
 * ✅ Sign lease agreement
 * PUT /bookings/:id/sign-lease
 * Used by GUEST to confirm they've read and agreed to the lease
 */
router.put("/sign-lease/:id", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const { signatureType, signatureDataUrl, typedName } = req.body;

    // ── Validate signature payload ──
    if (signatureType !== "drawn" && signatureType !== "typed") {
      return res.status(400).json({
        error: "signatureType must be 'drawn' or 'typed'",
      });
    }
    if (signatureType === "drawn" && !signatureDataUrl) {
      return res.status(400).json({ error: "A drawn signature is required" });
    }
    const trimmedTypedName = typeof typedName === "string" ? typedName.trim() : "";
    if (signatureType === "typed" && (!trimmedTypedName || trimmedTypedName.length > 200)) {
      return res.status(400).json({ error: "A typed signature name is required" });
    }

    // ── Fetch booking ──
    const booking = await Booking.findById(id);
    if (!booking) {
      return res.status(404).json({ error: "Booking not found" });
    }

    // ── Verify user is the guest ──
    if (booking.guest.toString() !== userId) {
      return res.status(403).json({
        error: "You are not authorized to sign this lease",
      });
    }

    // ── Check if lease exists ──
    if (!booking.leaseUrl) {
      return res.status(400).json({
        error: "No lease agreement has been uploaded for this booking",
      });
    }

    // ── Hash the lease document's actual bytes at signing time, so there's
    // a tamper-evident record of exactly what was agreed to (the lease URL
    // alone doesn't prove the file wasn't swapped afterwards). Never blocks
    // signing if this fails -- the signature itself is still captured.
    let leaseDocumentHash = null;
    try {
      const leaseBuffer = await privateFiles.readBuffer(booking.leaseUrl);
      leaseDocumentHash = createHash("sha256").update(leaseBuffer).digest("hex");
    } catch (hashErr) {
      console.error(`Failed to hash lease document for booking ${id}:`, hashErr.message);
    }

    // ── Update booking with lease signature ──
    booking.leaseSignedAt = new Date();
    booking.signatureType = signatureType;
    booking.signatureDataUrl = signatureType === "drawn" ? signatureDataUrl : undefined;
    booking.signatureTypedName = signatureType === "typed" ? trimmedTypedName : undefined;
    booking.signedIp = req.ip;
    booking.leaseDocumentHash = leaseDocumentHash;
    const updatedBooking = await booking.save();

    // ── Optional: Send email notification to host ──
    const property = await Property.findById(booking.property).populate("host");
    const guest = await User.findById(booking.guest);

    if (property && guest) {
      const hostUser = property.host;
      sendEmail({
        to: hostUser.email,
        subject: `Guest signed lease agreement for ${listingName(property)}`,
        html: `
          <div style="font-family: 'Manrope', Arial, sans-serif; background-color: #f4f4f7; padding: 20px;">
            <div style="max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 8px; overflow: hidden; box-shadow: 0 4px 12px rgba(0,0,0,0.05);">
              <div style="background-color: #f0f0f0; padding: 20px; text-align: center;">
                <img src="https://www.vencome.com/logo-blue.png" alt="VenCome" style="max-width: 150px;">
              </div>
              <div style="padding: 30px; color: #333;">
                <h2 style="color: #305CDE; text-align: center; margin-top: 0;">Lease Agreement Signed ✓</h2>
                <p>Hi <strong>${hostUser.firstName || "there"}</strong>,</p>
                <p><strong>${guest.firstName} ${
          guest.lastName
        }</strong> has signed the lease agreement for <strong>${
          listingName(property)
        }</strong>.</p>
                <div style="background-color: #f5f7ff; padding: 20px; margin: 25px 0; border-radius: 8px;">
                  <table width="100%" cellpadding="0" cellspacing="0" style="font-size: 14px;">
                    <tr>
                      <td style="padding: 6px 0; color: #666;">Guest</td>
                      <td style="padding: 6px 0; text-align: right; font-weight: 600;">${
                        guest.firstName
                      } ${guest.lastName}</td>
                    </tr>
                    <tr>
                      <td style="padding: 6px 0; color: #666;">Property</td>
                      <td style="padding: 6px 0; text-align: right; font-weight: 600;">${
                        listingName(property)
                      }</td>
                    </tr>
                    <tr>
                      <td style="padding: 6px 0; color: #666;">Signed on</td>
                      <td style="padding: 6px 0; text-align: right; font-weight: 600;">${new Date().toLocaleDateString()}</td>
                    </tr>
                  </table>
                </div>
                <p>The booking is now ready to proceed. You can message the guest or update the booking status from your dashboard.</p>
              </div>
              <div style="background-color: #f0f0f0; padding: 20px; text-align: center; font-size: 12px; color: #888;">
                This is an automated message, please do not reply.<br />
                © ${new Date().getFullYear()} VenCome. All rights reserved.
              </div>
            </div>
          </div>
        `,
      });
    }

    res.status(200).json({
      success: true,
      message: "Lease agreement signed successfully",
      leaseSignedAt: updatedBooking.leaseSignedAt,
      signatureType: updatedBooking.signatureType,
      signedIp: updatedBooking.signedIp,
    });
  } catch (err) {
    console.error("Error signing lease:", err);
    res.status(500).json({
      error: "Server error",
      details: err.message,
    });
  }
});

/**
 * The lease file itself, streamed to the guest, host or an admin. Lease files
 * have no public link.
 * GET /bookings/:id/lease/file
 */
router.get("/:id/lease/file", auth, async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.id);
    if (!booking || !booking.leaseUrl || !canSeeLease(booking, req.user)) {
      return res.status(404).json({ error: "Lease not found" });
    }
    const extension = path.extname(booking.leaseUrl.split("?")[0]) || ".pdf";
    await privateFiles.streamFile(res, booking.leaseUrl, `lease-agreement${extension}`);
  } catch (err) {
    console.error("Error streaming lease:", err.message);
    if (!res.headersSent) res.status(500).json({ error: "Could not open the lease" });
  }
});

/**
 * ✅ Get lease agreement details for a booking
 * GET /bookings/:id/lease
 * Used to check lease status and URL
 */
// A lease is seen only by the guest, the host and admins.
const canSeeLease = (booking, user) =>
  user?.isAdmin === true ||
  String(booking.guest) === String(user?.id) ||
  String(booking.host) === String(user?.id);

router.get("/:id/lease", auth, async (req, res) => {
  try {
    const { id } = req.params;

    const booking = await Booking.findById(id);
    if (!booking || !canSeeLease(booking, req.user)) {
      return res.status(404).json({ error: "Booking not found" });
    }

    res.status(200).json({
      success: true,
      leaseUrl: booking.leaseUrl || null,
      leaseSignedAt: booking.leaseSignedAt || null,
      leaseStatus: booking.leaseSignedAt ? "signed" : "pending",
    });
  } catch (err) {
    console.error("Error fetching lease details:", err);
    res.status(500).json({
      error: "Server error",
      details: err.message,
    });
  }
});

/**
 * ✅ Delete lease agreement
 * DELETE /bookings/:id/lease
 * Used by HOST to remove a lease (only if not yet signed by guest)
 */
router.delete("/:id/lease", auth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const booking = await Booking.findById(id).populate("property");
    if (!booking) {
      return res.status(404).json({ error: "Booking not found" });
    }

    // ── Verify user is the host ──
    const property = await Property.findById(booking.property._id);
    if (!property || property.host.toString() !== userId) {
      return res.status(403).json({
        error: "You are not authorized to delete this lease",
      });
    }

    // ── Prevent deletion if already signed ──
    if (booking.leaseSignedAt) {
      return res.status(400).json({
        error: "Cannot delete a lease that has already been signed",
      });
    }

    // ── Delete from R2 ──
    if (booking.leaseUrl) {
      await deleteFileFromR2(booking.leaseUrl);
    }

    // ── Update booking ──
    booking.leaseUrl = null;
    await booking.save();

    res.status(200).json({
      success: true,
      message: "Lease agreement deleted successfully",
    });
  } catch (err) {
    console.error("Error deleting lease:", err);
    res.status(500).json({
      error: "Server error",
      details: err.message,
    });
  }
});

// Guest-facing visibility into Property.unitsCount (identical bookable
// units, e.g. "5 identical chairs" on one listing) for a specific date
// range -- reuses the exact same getUnitOccupancy logic that POST /bookings
// uses to actually assign/reject bookings, so what the guest sees here is
// guaranteed consistent with what the booking endpoint will do. Only
// meaningful when unitsCount > 1, but returns correct numbers regardless.
router.get("/property/:propertyId/unit-availability", async (req, res) => {
  try {
    const { checkIn, checkOut } = req.query;
    const checkInDate = new Date(checkIn);
    const checkOutDate = new Date(checkOut);
    if (!checkIn || !checkOut || isNaN(checkInDate) || isNaN(checkOutDate)) {
      return res.status(404).json({ error: "Property not found" });
    }

    // Same slug-or-ObjectId resolution as GET /property/:propertyId/booked-dates
    // just below -- property pages are accessed by slug, not just raw
    // ObjectId, so both need to resolve to the real _id.
    const isObjectId = /^[0-9a-fA-F]{24}$/.test(req.params.propertyId);
    const property = isObjectId
      ? await Property.findById(req.params.propertyId).select("_id unitsCount blockedDates")
      : await Property.findOne({ slug: req.params.propertyId }).select("_id unitsCount blockedDates");
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }

    const unitsCount = property.unitsCount || 1;
    const occupancy = await getUnitOccupancy(property, checkInDate, checkOutDate);
    const fullyBooked = isFullyBooked(occupancy, unitsCount);
    const unitsAvailable = occupancy.blockedAll
      ? 0
      : Math.max(0, unitsCount - occupancy.takenUnits.size);

    res.json({
      unitsCount,
      unitsAvailable,
      isFullyBooked: fullyBooked,
      // Specific unit numbers occupied for this exact date range, so the
      // client can render per-unit state (e.g. gray out unit 2 specifically)
      // instead of just a count. blockedAll means every unit is closed
      // regardless of individual unitIndex, so report all of them taken.
      takenUnits: occupancy.blockedAll
        ? Array.from({ length: unitsCount }, (_, i) => i + 1)
        : Array.from(occupancy.takenUnits),
    });
  } catch (err) {
    console.error("Error fetching unit availability:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// Days members have picked that leave no unit free.
async function memberClosedDays(property) {
  const days = await MembershipDay.find({ property: property._id, date: { $gte: londonDate(new Date()) } }).select("date");
  const taken = days.reduce((count, day) => count.set(day.date, (count.get(day.date) || 0) + 1), new Map());
  return [...taken].filter(([, units]) => units >= (property.unitsCount || 1)).map(([date]) => date);
}

router.get("/property/:propertyId/booked-dates", async (req, res) => {
  try {
    const Booking = require("../models/Booking");
    // Property pages are now accessed by slug (the canonical URL), not just
    // raw ObjectId -- resolve either one to the real _id before querying,
    // same pattern as routes/categories.js. Without this, a slug here threw
    // a Mongoose CastError on every request, flattened into a silent 500.
    const isObjectId = /^[0-9a-fA-F]{24}$/.test(req.params.propertyId);
    const property = isObjectId
      ? await Property.findById(req.params.propertyId).select("_id unitsCount")
      : await Property.findOne({ slug: req.params.propertyId }).select("_id unitsCount");
    if (!property) {
      return res.json({ success: true, bookedDates: [] });
    }

    const bookings = await Booking.find({
      property: property._id,
      ...occupyingBookingFilter(),
    }).select("checkIn checkOut");

    const bookedDates = bookings.map((b) => ({
      start: b.checkIn,
      end: b.checkOut,
    }));

    res.json({ success: true, bookedDates, closedDays: await memberClosedDays(property) });
  } catch (err) {
    console.error("Error fetching booked dates:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// NOTE: booking cancellation (customer or host) is handled by the single
// policy-aware DELETE /:id/cancel route above — it actually talks to Stripe
// (refund or release-hold as appropriate) and respects the property's
// refund policy. This used to be a second, parallel POST /:id/cancel route
// that only flipped the status and emailed "a refund will be processed"
// without ever refunding anything. Removed to avoid two conflicting cancel
// paths; the client now calls DELETE /:id/cancel everywhere.

module.exports = router;
