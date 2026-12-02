/**
 * Apify token resolution with automatic failover across backup tokens.
 *
 * Each store env var (APIFY_TOKEN_KOMPLETT, APIFY_TOKEN_WEBHALLEN, APIFY_TOKEN_INET)
 * can hold a single token or a comma-separated list of tokens (primary first,
 * backups after), with APIFY_TOKEN appended as a shared fallback. When a token
 * hits Apify's monthly Free-plan cap or returns 401/403 auth/quota errors, it
 * is cooled down in memory and the next configured token is tried immediately.
 */

const TOKEN_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const exhaustedUntil = new Map();

function splitTokens(raw) {
  return String(raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Return unique non-empty Apify tokens for `envVar`, falling back to `APIFY_TOKEN`. */
export function resolveApifyTokens(envVar, env = process.env) {
  const seen = new Set();
  const list = [];
  for (const candidate of [...splitTokens(env?.[envVar]), ...splitTokens(env?.APIFY_TOKEN)]) {
    if (!seen.has(candidate)) {
      seen.add(candidate);
      list.push(candidate);
    }
  }
  return list;
}

/** Primary (first) non-cooled-down token for `envVar`, or first configured token. */
export function resolvePrimaryApifyToken(envVar, env = process.env, nowMs = Date.now()) {
  const list = resolveApifyTokens(envVar, env);
  if (!list.length) return '';
  return list.find((t) => (exhaustedUntil.get(t) ?? 0) <= nowMs) ?? list[0];
}

export function isApifyTokenQuotaOrAuthError(error) {
  const status = error?.statusCode ?? error?.status;
  if (status === 401) return true;
  const msg = String(error?.message ?? '');
  if (/monthly usage included in the Free plan|exceeded.*usage|usage limit|authentication token is not valid|user was not found/i.test(msg)) {
    return true;
  }
  return status === 403 && /usage|limit|plan|quota|billing|token/i.test(msg);
}

export function clearApifyTokenCooldowns() {
  exhaustedUntil.clear();
}

/**
 * Execute `fn(token)` trying configured tokens in order, failing over when
 * Apify rejects a token for quota exhaustion or invalid auth.
 */
export async function runWithApifyTokenPool({
  envVar,
  explicitToken = null,
  fn,
  logger = console,
  env = process.env,
  now = () => Date.now(),
}) {
  const direct = String(explicitToken ?? '').trim();
  if (direct) return fn(direct);

  const all = resolveApifyTokens(envVar, env);
  if (!all.length) {
    throw new Error(`No Apify token configured (${envVar} or APIFY_TOKEN).`);
  }

  const nowMs = now();
  const active = all.filter((t) => (exhaustedUntil.get(t) ?? 0) <= nowMs);
  const order = active.length ? active : all;

  let lastError = null;
  for (let i = 0; i < order.length; i += 1) {
    const token = order[i];
    try {
      const result = await fn(token);
      exhaustedUntil.delete(token);
      return result;
    } catch (error) {
      lastError = error;
      if (!isApifyTokenQuotaOrAuthError(error)) throw error;
      exhaustedUntil.set(token, now() + TOKEN_COOLDOWN_MS);
      if (i + 1 < order.length) {
        logger.warn?.(`[apify] ${envVar} token #${i + 1} unavailable (${error.message.slice(0, 100)}) — trying backup token #${i + 2}.`);
      }
    }
  }
  throw lastError;
}
