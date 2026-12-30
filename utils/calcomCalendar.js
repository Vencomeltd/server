// Host-level Cal.com connection. Unlike Google/Outlook, Cal.com connects via
// a personal API key the host generates themselves (Cal.com dashboard ->
// Settings -> Developer -> API Keys) and pastes into VenCome -- no OAuth app
// registration needed.
//
// Cal.com is a scheduling platform built around "event types", not a plain
// calendar -- there's no generic "create an arbitrary event" API the way
// Google/Outlook have. So this is pull-only: VenCome reads the host's
// existing Cal.com bookings and blocks those dates on VenCome availability.
// It does not push VenCome bookings out to Cal.com.

const API_BASE = "https://api.cal.com/v2";

const headers = (apiKey, version) => ({ Authorization: `Bearer ${apiKey}`, "cal-api-version": version });

async function verifyApiKey(apiKey) {
  const res = await fetch(`${API_BASE}/me`, { headers: headers(apiKey, "2024-08-13") });
  if (!res.ok) throw new Error("Invalid Cal.com API key");
  const data = await res.json();
  return data.data || null; // { id, username, email, ... }
}

// Every upcoming booking, a page at a time.
async function listBookings(apiKey) {
  const bookings = [];
  let cursor;
  do {
    const params = new URLSearchParams({ status: "upcoming", limit: "100" });
    if (cursor) params.set("cursor", cursor);
    const res = await fetch(`${API_BASE}/bookings?${params}`, { headers: headers(apiKey, "2026-05-01") });
    if (!res.ok) throw new Error(`Cal.com list bookings failed: ${res.status}`);
    const data = await res.json();
    bookings.push(...(data.data || []));
    cursor = data.pagination?.hasMore ? data.pagination.nextCursor : null;
  } while (cursor);

  return bookings
    .filter((booking) => booking.start && booking.end)
    .map((booking) => ({
      id: String(booking.uid || booking.id),
      start: booking.start,
      end: booking.end,
    }));
}

module.exports = {
  verifyApiKey,
  listBookings,
};
