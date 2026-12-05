const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { repoRoot } = require('../helpers/app-vm');

const publicDir = path.join(repoRoot, 'Public');
const workerPath = path.join(publicDir, 'sw.js');
const workerSource = fs.readFileSync(workerPath, 'utf8');
const origin = 'https://qrturbo.test';

function extractWorkerMetadata() {
  const version = workerSource.match(/const CACHE_VERSION = '([^']+)'/);
  const urls = workerSource.match(/const PRECACHE_URLS = \[([\s\S]*?)\];/);

  assert.ok(version, 'Could not find CACHE_VERSION in sw.js');
  assert.ok(urls, 'Could not find PRECACHE_URLS in sw.js');

  return {
    version: version[1],
    cacheName: `qrturbo-static-${version[1]}`,
    urls: [...urls[1].matchAll(/'([^']+)'/g)].map(match => match[1])
  };
}

function precacheFingerprint(urls) {
  const digest = crypto.createHash('sha256');

  for (const url of [...urls].sort()) {
    const relativePath = url === '/' ? 'index.html' : url.replace(/^\//, '');
    digest.update(url);
    digest.update('\0');
    digest.update(fs.readFileSync(path.join(publicDir, relativePath)));
    digest.update('\0');
  }

  return digest.digest('hex').slice(0, 12);
}

function normalizedKey(input, ignoreSearch = false) {
  const rawUrl = typeof input === 'string' || input instanceof URL
    ? input.toString()
    : input.url;
  const url = new URL(rawUrl, origin);
  if (ignoreSearch) {
    url.search = '';
  }
  return url.href;
}

function cloned(response) {
  return typeof response.clone === 'function' ? response.clone() : response;
}

function makeHarness({ cacheNames = [], fetchImpl, cachePutError = false, search = '' } = {}) {
  const listeners = new Map();
  const stores = new Map();
  const deletedCaches = [];
  const networkRequests = [];
  let skipWaitingCalled = false;
  let clientsClaimed = false;

  function makeStore() {
    const entries = new Map();
    const addAllCalls = [];

    return {
      entries,
      addAllCalls,
      async addAll(requests) {
        addAllCalls.push([...requests]);
        for (const request of requests) {
          entries.set(normalizedKey(request), new Response(`precache:${new URL(request.url).pathname}`));
        }
      },
      async put(key, response) {
        if (cachePutError) {
          throw new Error('Cache quota exceeded');
        }
        entries.set(normalizedKey(key), cloned(response));
      },
      async match(key, options = {}) {
        const expected = normalizedKey(key, options.ignoreSearch);
        for (const [storedKey, response] of entries) {
          if (normalizedKey(storedKey, options.ignoreSearch) === expected) {
            return cloned(response);
          }
        }
        return undefined;
      },
      async keys() {
        return [...entries.keys()].map(key => new Request(key));
      }
    };
  }

  for (const name of cacheNames) {
    stores.set(name, makeStore());
  }

  const caches = {
    async open(name) {
      if (!stores.has(name)) {
        stores.set(name, makeStore());
      }
      return stores.get(name);
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      deletedCaches.push(name);
      return stores.delete(name);
    },
    async match(key, options = {}) {
      for (const store of stores.values()) {
        const response = await store.match(key, options);
        if (response) return response;
      }
      return undefined;
    }
  };

  const self = {
    location: { origin, search },
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    async skipWaiting() {
      skipWaitingCalled = true;
    },
    clients: {
      async claim() {
        clientsClaimed = true;
      }
    }
  };

  const context = vm.createContext({
    caches,
    console,
    fetch: async request => {
      networkRequests.push(request);
      if (!fetchImpl) throw new TypeError('offline');
      return fetchImpl(request);
    },
    Request,
    Response,
    self,
    Set,
    URL
  });
  vm.runInContext(workerSource, context, { filename: workerPath });

  async function dispatchLifecycle(type) {
    let work;
    listeners.get(type)({
      waitUntil(promise) {
        work = promise;
      }
    });
    await work;
  }

  async function dispatchMessage(data) {
    let work;
    listeners.get('message')({
      data,
      waitUntil(promise) {
        work = promise;
      }
    });
    await work;
  }

  async function dispatchFetch(request) {
    let response;
    listeners.get('fetch')({
      request,
      respondWith(promise) {
        response = promise;
      }
    });
    return response;
  }

  return {
    caches,
    deletedCaches,
    dispatchFetch,
    dispatchLifecycle,
    dispatchMessage,
    get clientsClaimed() { return clientsClaimed; },
    get skipWaitingCalled() { return skipWaitingCalled; },
    networkRequests,
    stores
  };
}

function navigationRequest(pathname) {
  const request = new Request(`${origin}${pathname}`);
  Object.defineProperty(request, 'mode', { value: 'navigate' });
  return request;
}

test('precache content fingerprint is part of the cache version', () => {
  const { version, urls } = extractWorkerMetadata();
  const versionMatch = version.match(/^v(\d+)-([a-f0-9]{12})$/);

  assert.ok(versionMatch, 'CACHE_VERSION must contain a release number and 12-character content fingerprint');
  const expectedFingerprint = precacheFingerprint(urls);
  assert.equal(
    versionMatch[2],
    expectedFingerprint,
    `Precached content changed; update CACHE_VERSION to v${versionMatch[1]}-${expectedFingerprint}`
  );
});

test('install bypasses the HTTP cache and immediately activates the new worker', async () => {
  const { cacheName, urls } = extractWorkerMetadata();
  const harness = makeHarness();

  await harness.dispatchLifecycle('install');

  const calls = harness.stores.get(cacheName).addAllCalls;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, urls.length);
  assert.ok(calls[0].every(request => request.cache === 'reload'));
  assert.equal(harness.skipWaitingCalled, true);
});

test('activation deletes obsolete QRTurbo caches and keeps other apps\' caches', async () => {
  const { cacheName } = extractWorkerMetadata();
  const harness = makeHarness({
    cacheNames: ['qrturbo-static-v4', 'qrturbo-runtime-v3', cacheName, 'another-app-v1']
  });

  await harness.dispatchLifecycle('activate');

  assert.deepEqual(harness.deletedCaches.sort(), ['qrturbo-runtime-v3', 'qrturbo-static-v4']);
  assert.deepEqual((await harness.caches.keys()).sort(), ['another-app-v1', cacheName].sort());
  assert.equal(harness.clientsClaimed, true);
});

function htmlResponse(body) {
  return new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

test('activation keeps pages visited in earlier releases, the newest copy first', async () => {
  const { cacheName } = extractWorkerMetadata();
  const v6 = 'qrturbo-static-v6-aaaaaaaaaaaa';
  const v7 = 'qrturbo-static-v7-bbbbbbbbbbbb';
  const harness = makeHarness({ cacheNames: [v6, v7, cacheName] });
  const older = await harness.caches.open(v6);
  const previous = await harness.caches.open(v7);
  const current = await harness.caches.open(cacheName);
  await older.put('/fi/', htmlResponse('V6 FI'));
  await older.put('/sv/', htmlResponse('V6 SV'));
  await previous.put('/fi/', htmlResponse('V7 FI'));
  await previous.put('/de/wifi-qr-code/', htmlResponse('V7 DE WIFI'));
  await previous.put('/ja/', htmlResponse('V7 JA'));
  await previous.put('/index.html', htmlResponse('V7 INDEX'));
  await previous.put('/js/app.js', new Response('V7 APP', { headers: { 'Content-Type': 'text/javascript' } }));
  await previous.put('/not-a-page/', new Response('{}', { headers: { 'Content-Type': 'application/json' } }));
  await current.put('/index.html', htmlResponse('NEW INDEX'));
  await current.put('/ja/', htmlResponse('NEW JA'));

  await harness.dispatchLifecycle('activate');

  const text = async pathname => {
    const response = await current.match(pathname);
    return response ? response.text() : null;
  };
  assert.equal(await text('/fi/'), 'V7 FI');
  assert.equal(await text('/sv/'), 'V6 SV');
  assert.equal(await text('/de/wifi-qr-code/'), 'V7 DE WIFI');
  // The new release's own copies and precached files never come from an old cache.
  assert.equal(await text('/ja/'), 'NEW JA');
  assert.equal(await text('/index.html'), 'NEW INDEX');
  assert.equal(await text('/js/app.js'), null);
  assert.equal(await text('/not-a-page/'), null);
  assert.deepEqual(harness.deletedCaches.sort(), [v6, v7]);
  assert.equal(harness.clientsClaimed, true);
});

test('activation still replaces old caches when copying visited pages fails', async () => {
  const { cacheName } = extractWorkerMetadata();
  const v7 = 'qrturbo-static-v7-bbbbbbbbbbbb';
  const harness = makeHarness({ cacheNames: [v7, cacheName] });
  const previous = await harness.caches.open(v7);
  previous.keys = async () => {
    throw new Error('Cache unavailable');
  };

  await harness.dispatchLifecycle('activate');

  assert.deepEqual(harness.deletedCaches, [v7]);
  assert.equal(harness.clientsClaimed, true);
});

test('offline navigation serves the requested cached document before index fallback', async () => {
  const { cacheName } = extractWorkerMetadata();
  const harness = makeHarness({ cacheNames: [cacheName] });
  const cache = await harness.caches.open(cacheName);
  await cache.put('/index.html', new Response('INDEX'));
  await cache.put('/privacy.html', new Response('PRIVACY'));
  await cache.put('/terms.html', new Response('TERMS'));

  assert.equal(
    await (await harness.dispatchFetch(navigationRequest('/privacy.html?language=fi'))).text(),
    'PRIVACY'
  );
  assert.equal(
    await (await harness.dispatchFetch(navigationRequest('/terms.html'))).text(),
    'TERMS'
  );
  assert.equal(
    await (await harness.dispatchFetch(navigationRequest('/not-precached'))).text(),
    'INDEX'
  );
});

test('online navigation refreshes the exact offline document', async () => {
  const { cacheName } = extractWorkerMetadata();
  const harness = makeHarness({
    cacheNames: [cacheName],
    fetchImpl: async () => new Response('NEW PRIVACY', { status: 200 })
  });
  const cache = await harness.caches.open(cacheName);
  await cache.put('/privacy.html', new Response('OLD PRIVACY'));

  const response = await harness.dispatchFetch(navigationRequest('/privacy.html'));

  assert.equal(await response.text(), 'NEW PRIVACY');
  assert.equal(await (await cache.match('/privacy.html')).text(), 'NEW PRIVACY');
  assert.equal(harness.networkRequests[0].cache, 'no-cache');
});

test('precache assets revalidate online and use the refreshed response offline', async () => {
  const { cacheName } = extractWorkerMetadata();
  let online = true;
  const harness = makeHarness({
    cacheNames: [cacheName],
    fetchImpl: async () => {
      if (!online) throw new TypeError('offline');
      return new Response('NEW APP', { status: 200 });
    }
  });
  const cache = await harness.caches.open(cacheName);
  await cache.put('/js/app.js', new Response('OLD APP'));
  const request = new Request(`${origin}/js/app.js`);

  assert.equal(await (await harness.dispatchFetch(request)).text(), 'NEW APP');
  assert.equal(await (await cache.match('/js/app.js')).text(), 'NEW APP');
  assert.equal(harness.networkRequests[0].cache, 'no-cache');

  online = false;
  assert.equal(await (await harness.dispatchFetch(request)).text(), 'NEW APP');
});

test('cache write failures do not discard successful network responses', async () => {
  const harness = makeHarness({
    cachePutError: true,
    fetchImpl: async request => new Response(`NETWORK:${new URL(request.url).pathname}`, { status: 200 })
  });

  const asset = await harness.dispatchFetch(new Request(`${origin}/js/app.js`));
  assert.equal(await asset.text(), 'NETWORK:/js/app.js');

  const navigation = await harness.dispatchFetch(navigationRequest('/privacy.html'));
  assert.equal(await navigation.text(), 'NETWORK:/privacy.html');
});

test('offline navigation falls back to the home page in the same language', async () => {
  const { cacheName } = extractWorkerMetadata();
  const harness = makeHarness({ cacheNames: [cacheName] });
  const cache = await harness.caches.open(cacheName);
  await cache.put('/index.html', new Response('INDEX'));
  await cache.put('/fi/', new Response('FI HOME'));
  await cache.put('/fi/wifi-qr-code/', new Response('FI WIFI'));

  assert.equal(await (await harness.dispatchFetch(navigationRequest('/fi/wifi-qr-code/'))).text(), 'FI WIFI');
  assert.equal(await (await harness.dispatchFetch(navigationRequest('/fi/vcard-qr-code/'))).text(), 'FI HOME');
  assert.equal(await (await harness.dispatchFetch(navigationRequest('/de/vcard-qr-code/'))).text(), 'INDEX');
  assert.equal(await (await harness.dispatchFetch(navigationRequest('/vcard-qr-code/'))).text(), 'INDEX');
});

test('online navigation caches visited HTML pages but not other responses', async () => {
  const { cacheName } = extractWorkerMetadata();
  const harness = makeHarness({
    cacheNames: [cacheName],
    fetchImpl: async request => {
      const { pathname } = new URL(request.url);
      const type = pathname.endsWith('/') ? 'text/html; charset=utf-8' : 'application/json';
      return new Response(`PAGE:${pathname}`, { status: 200, headers: { 'Content-Type': type } });
    }
  });
  const cache = await harness.caches.open(cacheName);

  await harness.dispatchFetch(navigationRequest('/sv/email-qr-code/'));
  await harness.dispatchFetch(navigationRequest('/manifest.webmanifest'));

  assert.equal(await (await cache.match('/sv/email-qr-code/')).text(), 'PAGE:/sv/email-qr-code/');
  assert.equal(await cache.match('/manifest.webmanifest'), undefined);
});

test('pages ask the worker to keep themselves and their language home offline', async () => {
  const { cacheName } = extractWorkerMetadata();
  const harness = makeHarness({
    cacheNames: [cacheName],
    fetchImpl: async request => new Response(`PAGE:${new URL(request.url).pathname}`, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' }
    })
  });

  await harness.dispatchMessage({ type: 'cache-page', path: '/ja/wifi-qr-code/' });
  await harness.dispatchMessage({ type: 'cache-page', path: 'https://evil.example/steal' });
  await harness.dispatchMessage({ type: 'something-else', path: '/ko/' });

  const cache = await harness.caches.open(cacheName);
  assert.equal(await (await cache.match('/ja/wifi-qr-code/')).text(), 'PAGE:/ja/wifi-qr-code/');
  assert.equal(await (await cache.match('/ja/')).text(), 'PAGE:/ja/');
  assert.equal(await cache.match('/ko/'), undefined);
  assert.deepEqual(
    harness.networkRequests.map(request => new URL(request.url).href).sort(),
    [`${origin}/ja/`, `${origin}/ja/wifi-qr-code/`]
  );
  assert.ok(harness.networkRequests.every(request => request.cache === 'no-cache'));
});

test('version-matched precached assets are served CacheFirst without network requests', async () => {
  const { cacheName } = extractWorkerMetadata();
  const harness = makeHarness({
    cacheNames: [cacheName],
    search: '?v=2.0.2',
    fetchImpl: async request => new Response(`NETWORK:${new URL(request.url).search}`, { status: 200 })
  });
  const cache = await harness.caches.open(cacheName);
  await cache.put('/js/app.js', new Response('CACHED APP'));

  const matched = await harness.dispatchFetch(new Request(`${origin}/js/app.js?v=2.0.2`));
  assert.equal(await matched.text(), 'CACHED APP');
  assert.equal(harness.networkRequests.length, 0);

  // Mismatched or unversioned requests still revalidate online.
  const mismatched = await harness.dispatchFetch(new Request(`${origin}/js/app.js?v=2.0.3`));
  assert.equal(await mismatched.text(), 'NETWORK:?v=2.0.3');
  assert.equal(harness.networkRequests.length, 1);

  const unversioned = await harness.dispatchFetch(new Request(`${origin}/js/app.js`));
  assert.equal(await unversioned.text(), 'NETWORK:');
  assert.equal(harness.networkRequests.length, 2);
});
