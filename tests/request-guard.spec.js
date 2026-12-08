import { test, expect } from '@playwright/test';
import { createRestAPIClient } from 'masto';

import { guardFetch } from '../src/iphanpy-overrides/utils/request-guard.js';

const API = 'https://toots.example/api/v1';
const auth = (token) => ({ headers: { Authorization: `Bearer ${token}` } });

// Fake server: counts requests, answers with JSON (or what `respond` returns)
function fakeServer(respond = () => ({ status: 200, body: [] })) {
  const requests = [];
  const fetchFn = async (request) => {
    requests.push(`${request.method} ${request.url}`);
    await new Promise((r) => setTimeout(r, 10));
    const { status, body, headers } = respond(request);
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  };
  return { requests, fetchFn };
}

test.describe('request guard', () => {
  test('67 identical concurrent GETs send one request, all get the body', async () => {
    const server = fakeServer(() => ({ status: 200, body: [{ id: '1' }] }));
    const guarded = guardFetch(server.fetchFn);
    const url = `${API}/timelines/home?limit=5&since_id=117745984322886747`;
    const responses = await Promise.all(
      Array.from({ length: 67 }, () => guarded(url, auth('a'))),
    );
    expect(server.requests).toHaveLength(1);
    for (const response of responses) {
      expect(await response.json()).toEqual([{ id: '1' }]);
    }
  });

  test('repeats share a finished request for a while, then send again', async () => {
    const server = fakeServer();
    const guarded = guardFetch(server.fetchFn, { shareMs: 50 });
    const url = `${API}/notifications`;
    await guarded(url, auth('a'));
    await guarded(url, auth('a'));
    expect(server.requests).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 80));
    await guarded(url, auth('a'));
    expect(server.requests).toHaveLength(2);
  });

  test('different URLs and different accounts are not shared', async () => {
    const server = fakeServer();
    const guarded = guardFetch(server.fetchFn);
    await Promise.all([
      guarded(`${API}/notifications`, auth('a')),
      guarded(`${API}/notifications`, auth('b')),
      guarded(`${API}/announcements`, auth('a')),
    ]);
    expect(server.requests).toHaveLength(3);
  });

  test('writes are never shared and make the next read fresh', async () => {
    const server = fakeServer();
    const guarded = guardFetch(server.fetchFn);
    const status = `${API}/statuses/1`;
    await guarded(status, auth('a'));
    await guarded(`${status}/favourite`, { method: 'POST', ...auth('a') });
    await guarded(`${status}/favourite`, { method: 'POST', ...auth('a') });
    await guarded(status, auth('a'));
    expect(server.requests).toEqual([
      `GET ${status}`,
      `POST ${status}/favourite`,
      `POST ${status}/favourite`,
      `GET ${status}`,
    ]);
  });

  test('non-200 responses are kept for the shorter window (media processing poll)', async () => {
    let processing = true;
    const server = fakeServer(() =>
      processing
        ? { status: 206, body: { id: 'm1', url: null } }
        : { status: 200, body: { id: 'm1', url: 'https://x/m1.jpg' } },
    );
    const guarded = guardFetch(server.fetchFn, { shareMs: 500, shortShareMs: 50 });
    const url = `${API}/media/m1`;
    expect((await guarded(url, auth('a'))).status).toBe(206);
    expect((await guarded(url, auth('a'))).status).toBe(206); // still shared
    expect(server.requests).toHaveLength(1);
    processing = false;
    await new Promise((r) => setTimeout(r, 80)); // past the short window only
    expect(await (await guarded(url, auth('a'))).json()).toEqual({
      id: 'm1',
      url: 'https://x/m1.jpg',
    });
    expect(server.requests).toHaveLength(2);
  });

  test('failed requests are not shared', async () => {
    let calls = 0;
    const guarded = guardFetch(async () => {
      calls++;
      throw new TypeError('Load failed');
    });
    await expect(guarded(`${API}/markers`, auth('a'))).rejects.toThrow();
    await expect(guarded(`${API}/markers`, auth('a'))).rejects.toThrow();
    expect(calls).toBe(2);
  });

  test('after a 429, requests pause until the rate limit resets', async () => {
    let time = Date.parse('2026-12-07T10:00:00Z');
    const reset = new Date(time + 120_000).toISOString();
    let limited = true;
    const server = fakeServer(() =>
      limited
        ? {
            status: 429,
            body: { error: 'Too many requests' },
            headers: { 'X-RateLimit-Reset': reset },
          }
        : { status: 200, body: [] },
    );
    const guarded = guardFetch(server.fetchFn, { now: () => time });

    expect((await guarded(`${API}/timelines/home`, auth('a'))).status).toBe(429);
    // Other endpoints on the same account aren't sent while paused
    for (let i = 0; i < 20; i++) {
      const response = await guarded(`${API}/notifications?i=${i}`, auth('a'));
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: 'Too many requests' });
    }
    expect(server.requests).toHaveLength(1);

    // Another account on the same server isn't paused
    limited = false;
    expect((await guarded(`${API}/notifications`, auth('b'))).status).toBe(200);

    time += 121_000;
    expect((await guarded(`${API}/notifications`, auth('a'))).status).toBe(200);
    expect(server.requests).toHaveLength(3);
  });

  test('a burst of 429s reports the pause once, with its end time', async () => {
    const time = Date.parse('2026-12-07T10:00:00Z');
    const reset = time + 300_000;
    const server = fakeServer(() => ({
      status: 429,
      body: { error: 'Too many requests' },
      headers: { 'X-RateLimit-Reset': new Date(reset).toISOString() },
    }));
    const pauses = [];
    const guarded = guardFetch(server.fetchFn, {
      now: () => time,
      onPause: (host, until) => pauses.push({ host, until }),
    });
    // Already in flight when the limit hits, so all of them get a real 429
    await Promise.all(
      ['home', 'public', 'tag/a'].map((path) =>
        guarded(`${API}/timelines/${path}`, auth('a')),
      ),
    );
    await guarded(`${API}/notifications`, auth('a')); // paused, not reported again
    expect(pauses).toEqual([{ host: 'toots.example', until: reset }]);
  });

  test('non-API requests pass straight through', async () => {
    const server = fakeServer();
    const guarded = guardFetch(server.fetchFn);
    await Promise.all([
      guarded('https://toots.example/.well-known/nodeinfo'),
      guarded('https://toots.example/.well-known/nodeinfo'),
    ]);
    expect(server.requests).toHaveLength(2);
  });

  test('a request body still reaches the server', async () => {
    let body;
    const guarded = guardFetch(async (request) => {
      body = await request.text();
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    });
    await guarded(`${API}/statuses`, {
      method: 'POST',
      body: JSON.stringify({ status: 'hi' }),
    });
    expect(body).toBe('{"status":"hi"}');
  });

  test('through masto: a burst of home timeline checks hits the server once', async () => {
    const server = fakeServer(() => ({ status: 200, body: [{ id: '2' }] }));
    const realFetch = globalThis.fetch;
    globalThis.fetch = guardFetch(server.fetchFn);
    try {
      const masto = createRestAPIClient({
        url: 'https://toots.example',
        accessToken: 'a',
      });
      const results = await Promise.all(
        Array.from({ length: 67 }, () =>
          masto.v1.timelines.home
            .list({ limit: 5, since_id: '117745984322886747' })
            .values()
            .next(),
        ),
      );
      expect(server.requests).toHaveLength(1);
      expect(results.every(({ value }) => value[0].id === '2')).toBe(true);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
