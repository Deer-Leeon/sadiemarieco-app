const test = require('node:test');
const assert = require('node:assert/strict');
const { isReviewedReply } = require('../../lib/review-reply.js');

test('REVIEWED is the opt-out keyword', () => {
  assert.equal(isReviewedReply('REVIEWED'), true);
  assert.equal(isReviewedReply('reviewed'), true);
  assert.equal(isReviewedReply('  Reviewed.  '), true);
});

test('any other reply is not an opt-out', () => {
  assert.equal(isReviewedReply('I reviewed it'), false);
  assert.equal(isReviewedReply('REVIEWED thanks'), false);
  assert.equal(isReviewedReply('STOP'), false);
  assert.equal(isReviewedReply(''), false);
});
