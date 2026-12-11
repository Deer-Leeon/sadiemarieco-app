/**
 * Inbound "REVIEWED" keyword. The whole message must be that word.
 * Case and one trailing period do not count as a different reply.
 */

function isReviewedReply(body) {
  const text = String(body || '')
    .trim()
    .replace(/\.+$/g, '')
    .trim();
  return text.toLowerCase() === 'reviewed';
}

module.exports = {
  isReviewedReply,
};
