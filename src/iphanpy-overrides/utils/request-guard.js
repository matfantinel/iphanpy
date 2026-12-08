/**
 * API request guard
 *
 * In some situations (when many columns are being used, though I wasn't able to reproduce it),
 * Phanpy can fire the same API request many times a second. 
 * This triggers the server's rate limit and
 * causes subsequent requests to fail with a HTTP 429 error.
 * This guard overrides the global fetch function to:
 * - stop identical GET requests (same URL and account) from being sent multiple times in a short period
 * - pause requests to a server/account after a 429 until the limit resets
 */

const SHARE_MS = 5000;
const SHORT_SHARE_MS = 2000;
const MIN_PAUSE_MS = 5000;
const DEFAULT_PAUSE_MS = 60000;
const MAX_PAUSE_MS = 15 * 60000;

function pauseUntil(response, now) {
  const retryAfter = response.headers.get('Retry-After');
  const reset = retryAfter
    ? /^\d+$/.test(retryAfter)
      ? now + retryAfter * 1000
      : Date.parse(retryAfter)
    : Date.parse(response.headers.get('X-RateLimit-Reset')); // Mastodon's header
  const wait = Number.isFinite(reset) ? reset - now : DEFAULT_PAUSE_MS;
  return now + Math.min(Math.max(wait, MIN_PAUSE_MS), MAX_PAUSE_MS);
}

export function guardFetch(
  fetchFn,
  {
    shareMs = SHARE_MS,
    shortShareMs = SHORT_SHARE_MS,
    now = Date.now,
    onPause,
  } = {},
) {
  const shared = new Map();
  const pausedUntil = new Map();

  const track = (promise, account, host) =>
    promise.then((response) => {
      if (response.status === 429) {
        const isNewPause = !(pausedUntil.get(account) > now());
        const until = pauseUntil(response, now());
        pausedUntil.set(account, until);
        if (isNewPause) onPause?.(host, until);
      }
      return response;
    });

  return function guardedFetch(input, init) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return fetchFn(request);

    const account = `${url.origin} ${request.headers.get('Authorization') || ''}`;
    if (pausedUntil.get(account) > now()) {
      return Promise.resolve(
        new Response(JSON.stringify({ error: 'Too many requests' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }

    if (request.method !== 'GET') {
      shared.clear();
      return track(fetchFn(request), account, url.host);
    }

    const key = `${account} ${request.url}`;
    if (!shared.has(key)) {
      const promise = track(fetchFn(request), account, url.host);
      shared.set(key, promise);
      const forget = () => {
        if (shared.get(key) === promise) shared.delete(key);
      };
      promise.then(
        (response) =>
          setTimeout(
            forget,
            response.status === 200 ? shareMs : shortShareMs,
          ),
        forget,
      );
    }
    return shared.get(key).then((response) => response.clone());
  };
}
