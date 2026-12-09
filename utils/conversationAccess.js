const Conversation = require("../models/Conversation");

// Only the host and the guest of a conversation may read it, follow it live or
// write into it. Staff read and reply through the admin routes instead.
async function isParticipant(conversationId, userId) {
  if (!/^[a-f0-9]{24}$/i.test(String(conversationId))) return false;
  const conversation = await Conversation.findById(conversationId).select("host guest");
  return !!conversation && [conversation.host, conversation.guest].some((id) => String(id) === String(userId));
}

module.exports = { isParticipant };
