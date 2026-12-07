import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

process.env.CM_API_KEY_WYANDOTTE = 'dummy-key-for-tests';
process.env.CM_INTEGRATOR_ID = 'dummy-integrator-id-for-tests';

const route = await import('../src/app/api/cm-session/route');

const PROJECT_ID = 'g6stlhrr';
const BASE = 'http://localhost:3032/api/cm-session';

type FetchCall = { url: string; init?: RequestInit };
let fetchCalls: FetchCall[] = [];
const originalFetch = globalThis.fetch;
const originalConsoleError = console.error;

beforeEach(() => {
  fetchCalls = [];
  console.error = () => {};
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  console.error = originalConsoleError;
});

function stubFetch(responder: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchCalls.push({ url, init });
    return responder(url, init);
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function sanityMembers(roleNames: string[]) {
  return jsonResponse({
    members: [
      { isCurrentUser: false, roles: [{ name: 'administrator' }] },
      { isCurrentUser: true, roles: roleNames.map((name) => ({ name })) },
    ],
  });
}

function req({
  method = 'GET',
  projectId = PROJECT_ID as string | null,
  auth = 'Bearer good-token' as string | null,
} = {}) {
  const url = projectId === null ? BASE : `${BASE}?projectId=${encodeURIComponent(projectId)}`;
  const headers = new Headers();
  if (auth !== null) headers.set('authorization', auth);
  return new NextRequest(url, { method, headers });
}

function assertNoStore(res: Response) {
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('access-control-allow-origin'), null);
}

function happyPath(roles: string[]) {
  return (url: string) => {
    if (url.includes('api.sanity.io')) return sanityMembers(roles);
    if (url.includes('api.createsend.com')) {
      return jsonResponse({ SessionUrl: 'https://example.createsend.com/session/abc' });
    }
    throw new Error(`Unexpected fetch to ${url}`);
  };
}

// --- auth header -----------------------------------------------------------

test('missing Authorization header -> 401, no outbound calls', async () => {
  stubFetch(() => {
    throw new Error('should not fetch');
  });
  const res = await route.GET(req({ auth: null }));
  assert.equal(res.status, 401);
  assertNoStore(res);
  assert.equal(fetchCalls.length, 0);
});

for (const bad of ['good-token', 'Basic abc', 'Bearer ', 'Bearer    ', 'bearer good-token']) {
  test(`malformed Authorization header ${JSON.stringify(bad)} -> 401`, async () => {
    stubFetch(() => {
      throw new Error('should not fetch');
    });
    const res = await route.GET(req({ auth: bad }));
    assert.equal(res.status, 401);
    assertNoStore(res);
    assert.equal(fetchCalls.length, 0);
  });
}

// --- projectId -------------------------------------------------------------

for (const pid of ['otherproj', '', null]) {
  test(`unknown projectId ${JSON.stringify(pid)} -> 404 before any outbound call`, async () => {
    stubFetch(() => {
      throw new Error('should not fetch');
    });
    const res = await route.GET(req({ projectId: pid }));
    assert.equal(res.status, 404);
    assertNoStore(res);
    assert.equal(fetchCalls.length, 0);
  });
}

// --- Sanity verification ---------------------------------------------------

test('Sanity 401 -> 401, CM never called', async () => {
  stubFetch((url) => {
    if (url.includes('api.sanity.io')) return jsonResponse({ error: 'Unauthorized' }, 401);
    throw new Error(`Unexpected fetch to ${url}`);
  });
  const res = await route.GET(req());
  assert.equal(res.status, 401);
  assertNoStore(res);
  assert.equal(fetchCalls.length, 1);
});

test('Sanity 403 -> 403, CM never called', async () => {
  stubFetch((url) => {
    if (url.includes('api.sanity.io')) return jsonResponse({ error: 'Forbidden' }, 403);
    throw new Error(`Unexpected fetch to ${url}`);
  });
  const res = await route.GET(req());
  assert.equal(res.status, 403);
  assertNoStore(res);
  assert.equal(fetchCalls.length, 1);
});

test('Sanity network error -> 503', async () => {
  stubFetch(() => {
    throw new TypeError('fetch failed');
  });
  const res = await route.GET(req());
  assert.equal(res.status, 503);
  assertNoStore(res);
});

test('Sanity timeout (abort) -> 503', async () => {
  stubFetch(() => {
    throw new DOMException('The operation was aborted.', 'AbortError');
  });
  const res = await route.GET(req());
  assert.equal(res.status, 503);
  assertNoStore(res);
});

test('Sanity call targets the right project with the caller token and an abort signal', async () => {
  stubFetch(happyPath(['editor']));
  await route.GET(req());
  const sanity = fetchCalls[0];
  assert.equal(
    sanity.url,
    `https://api.sanity.io/v2021-06-07/projects/${PROJECT_ID}?includeMembers=true`,
  );
  assert.equal(new Headers(sanity.init?.headers).get('authorization'), 'Bearer good-token');
  assert.ok(sanity.init?.signal instanceof AbortSignal);
});

// --- roles -----------------------------------------------------------------

for (const roles of [['viewer'], ['contributor'], [], ['developer', 'viewer']]) {
  test(`disallowed role(s) ${JSON.stringify(roles)} -> 403, CM never called`, async () => {
    stubFetch(happyPath(roles));
    const res = await route.GET(req());
    assert.equal(res.status, 403);
    assertNoStore(res);
    assert.equal(fetchCalls.length, 1);
  });
}

test('no isCurrentUser member -> 403', async () => {
  stubFetch((url) => {
    if (url.includes('api.sanity.io')) {
      return jsonResponse({
        members: [{ isCurrentUser: false, roles: [{ name: 'administrator' }] }],
      });
    }
    throw new Error(`Unexpected fetch to ${url}`);
  });
  const res = await route.GET(req());
  assert.equal(res.status, 403);
  assertNoStore(res);
  assert.equal(fetchCalls.length, 1);
});

// --- Campaign Monitor ------------------------------------------------------

test('CM error -> generic 502 with no leaked detail', async () => {
  stubFetch((url) => {
    if (url.includes('api.sanity.io')) return sanityMembers(['administrator']);
    return jsonResponse({ Code: 50, Message: 'SECRET-CM-DETAIL: invalid API key xyz' }, 401);
  });
  const res = await route.GET(req());
  assert.equal(res.status, 502);
  assertNoStore(res);
  const text = await res.text();
  assert.ok(!text.includes('SECRET-CM-DETAIL'));
  assert.ok(!text.includes('50'));
  assert.deepEqual(JSON.parse(text), { error: 'Campaign Monitor error' });
});

test('CM 200 without SessionUrl -> generic 502', async () => {
  stubFetch((url) => {
    if (url.includes('api.sanity.io')) return sanityMembers(['administrator']);
    return jsonResponse({ Unexpected: true });
  });
  const res = await route.GET(req());
  assert.equal(res.status, 502);
  assertNoStore(res);
});

test('CM network error -> generic 502', async () => {
  stubFetch((url) => {
    if (url.includes('api.sanity.io')) return sanityMembers(['administrator']);
    throw new TypeError('fetch failed');
  });
  const res = await route.GET(req());
  assert.equal(res.status, 502);
  assertNoStore(res);
});

test('missing CM env -> 500 and CM never called', async () => {
  const saved = process.env.CM_API_KEY_WYANDOTTE;
  delete process.env.CM_API_KEY_WYANDOTTE;
  try {
    stubFetch(happyPath(['administrator']));
    const res = await route.GET(req());
    assert.equal(res.status, 500);
    assertNoStore(res);
    assert.equal(fetchCalls.length, 1);
  } finally {
    process.env.CM_API_KEY_WYANDOTTE = saved;
  }
});

// --- success ---------------------------------------------------------------

for (const role of ['administrator', 'editor']) {
  test(`success for role ${role} -> 200 {sessionUrl} and correct CM request`, async () => {
    stubFetch(happyPath([role]));
    const res = await route.GET(req());
    assert.equal(res.status, 200);
    assertNoStore(res);
    assert.deepEqual(await res.json(), {
      sessionUrl: 'https://example.createsend.com/session/abc',
    });

    assert.equal(fetchCalls.length, 2);
    const cm = fetchCalls[1];
    assert.equal(cm.url, 'https://api.createsend.com/api/v3.3/externalsession.json');
    assert.equal(cm.init?.method, 'PUT');
    assert.ok(cm.init?.signal instanceof AbortSignal);
    const headers = new Headers(cm.init?.headers);
    assert.equal(
      headers.get('authorization'),
      `Basic ${Buffer.from('dummy-key-for-tests:x').toString('base64')}`,
    );
    assert.deepEqual(JSON.parse(String(cm.init?.body)), {
      Email: 'fireridge@teequest.net',
      Chrome: 'All',
      Url: '/',
      IntegratorID: 'dummy-integrator-id-for-tests',
      ClientID: 'd1a2fcde2a0ce241e38a072db78d58c1',
    });
  });
}

test('success with multiple roles including an allowed one -> 200', async () => {
  stubFetch(happyPath(['viewer', 'editor']));
  const res = await route.GET(req());
  assert.equal(res.status, 200);
  assertNoStore(res);
});

// --- wrong method ----------------------------------------------------------

for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const) {
  test(`${method} -> 405 with Cache-Control: no-store`, async () => {
    stubFetch(() => {
      throw new Error('should not fetch');
    });
    const res = await route[method]();
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET');
    assertNoStore(res);
    assert.equal(fetchCalls.length, 0);
  });
}
