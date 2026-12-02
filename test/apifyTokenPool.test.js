import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clearApifyTokenCooldowns,
  isApifyTokenQuotaOrAuthError,
  resolveApifyTokens,
  runWithApifyTokenPool,
} from '../src/services/apifyTokenPool.js';

const silentLogger = { error() {}, warn() {}, log() {}, info() {} };

test('resolveApifyTokens splits comma-separated tokens and appends APIFY_TOKEN without duplicates', () => {
  const env = {
    APIFY_TOKEN_KOMPLETT: 'tok-a, tok-b ,tok-a',
    APIFY_TOKEN: 'tok-b,tok-c',
  };
  assert.deepEqual(resolveApifyTokens('APIFY_TOKEN_KOMPLETT', env), ['tok-a', 'tok-b', 'tok-c']);
});

test('runWithApifyTokenPool fails over on Free-plan quota error and cools down the exhausted token', async () => {
  clearApifyTokenCooldowns();
  const env = { APIFY_TOKEN_KOMPLETT: 'tok-exhausted,tok-good' };
  const tried = [];
  const res1 = await runWithApifyTokenPool({
    envVar: 'APIFY_TOKEN_KOMPLETT',
    env,
    logger: silentLogger,
    fn: async (tok) => {
      tried.push(tok);
      if (tok === 'tok-exhausted') {
        const err = new Error("You've used the $5.00 of monthly usage included in the Free plan");
        err.statusCode = 403;
        throw err;
      }
      return { ok: true, tok };
    },
  });
  assert.deepEqual(tried, ['tok-exhausted', 'tok-good']);
  assert.deepEqual(res1, { ok: true, tok: 'tok-good' });

  // Next call skips the cooled-down token immediately.
  tried.length = 0;
  const res2 = await runWithApifyTokenPool({
    envVar: 'APIFY_TOKEN_KOMPLETT',
    env,
    logger: silentLogger,
    fn: async (tok) => {
      tried.push(tok);
      return { ok: true, tok };
    },
  });
  assert.deepEqual(tried, ['tok-good']);
  assert.deepEqual(res2, { ok: true, tok: 'tok-good' });
  clearApifyTokenCooldowns();
});

test('isApifyTokenQuotaOrAuthError distinguishes quota/auth errors from transient errors', () => {
  assert.equal(isApifyTokenQuotaOrAuthError({ statusCode: 401, message: 'Unauthorized' }), true);
  assert.equal(isApifyTokenQuotaOrAuthError({ statusCode: 403, message: 'monthly usage included in the Free plan' }), true);
  assert.equal(isApifyTokenQuotaOrAuthError({ statusCode: 500, message: 'Internal Server Error' }), false);
});
