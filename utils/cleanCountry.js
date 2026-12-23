// The website's country list once shipped with its flag emojis double-encoded
// ("ðŸ‡¬ðŸ‡§ United Kingdom"), and editing a listing saved that text. Strip the
// prefix, whether it is the garbled form or a real flag.
const FLAG_PREFIX = /^\s*(?:ðŸ|\p{Regional_Indicator})[^A-Za-z]*/u;

const cleanCountry = (value) => (typeof value === "string" ? value.replace(FLAG_PREFIX, "") : value);

module.exports = { cleanCountry, FLAG_PREFIX };
