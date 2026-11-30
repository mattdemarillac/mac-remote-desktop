import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIceServers } from './ice.mjs';
import { loadConfig } from './config.mjs';

const base = (e = {}) => loadConfig({ STUN_URLS: 'stun:s:1', ...e });
const fakeFetch = (body, { ok = true, throws = false } = {}) => { const calls = []; const f = async (url, init) => { calls.push({ url, init }); if (throws) throw new Error('network down'); return { ok, json: async () => body }; }; f.calls = calls; return f; };

test('STUN only: browser and server both get the STUN list', async () => {
  const [b, s] = await buildIceServers(base());
  assert.deepEqual(b, [{ urls: ['stun:s:1'] }]);
  assert.deepEqual(s, ['stun:s:1']);
});

test('no STUN and no TURN: the browser list is empty (an entry without URLs would make RTCPeerConnection throw)', async () => {
  const [b, s] = await buildIceServers(base({ STUN_URLS: '' }));
  assert.deepEqual(b, []);
  assert.deepEqual(s, []);
});

test('fixed TURN server: browser gets credentials, server gets a credentialed URL with special characters escaped', async () => {
  const [b, s] = await buildIceServers(base({ TURN_URLS: 'turn:t:3478,turns:t:5349', TURN_USERNAME: 'us er', TURN_CREDENTIAL: 'p@ss/word' }));
  assert.deepEqual(b[1], { urls: ['turn:t:3478', 'turns:t:5349'], username: 'us er', credential: 'p@ss/word' });
  assert.deepEqual(s, ['stun:s:1', 'turn:us%20er:p%40ss%2Fword@t:3478', 'turns:us%20er:p%40ss%2Fword@t:5349']);
});

test('Cloudflare TURN: credentials are requested per session and only turn URLs are used', async () => {
  const f = fakeFetch({ iceServers: [{ urls: ['stun:cf:3478'] }, { urls: ['turn:cf:3478?transport=udp', 'turns:cf:5349'], username: 'cfu', credential: 'cfp' }] });
  const [b, s] = await buildIceServers(base({ CF_TURN_KEY_ID: 'KEY', CF_TURN_API_TOKEN: 'TOK' }), { fetchImpl: f });
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].url, /turn\/keys\/KEY\/credentials\/generate-ice-servers$/);
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer TOK');
  assert.equal(JSON.parse(f.calls[0].init.body).ttl, 3600);
  assert.deepEqual(b[1], { urls: ['turn:cf:3478?transport=udp', 'turns:cf:5349'], username: 'cfu', credential: 'cfp' });
  assert.ok(s.includes('turn:cfu:cfp@cf:3478?transport=udp') && s.includes('turns:cfu:cfp@cf:5349'));
  assert.ok(!s.some((x) => x.includes('stun:cf')), 'Cloudflare STUN entries without credentials are not added');
});

test('Cloudflare TURN failure is logged and STUN still works', async () => {
  const logs = [];
  const [b, s] = await buildIceServers(base({ CF_TURN_KEY_ID: 'K', CF_TURN_API_TOKEN: 'T' }), { fetchImpl: fakeFetch(null, { throws: true }), log: (...a) => logs.push(a.join(' ')) });
  assert.deepEqual(b, [{ urls: ['stun:s:1'] }]);
  assert.deepEqual(s, ['stun:s:1']);
  assert.match(logs[0], /cloudflare TURN failed: network down/);
});

test('Cloudflare answers without servers: nothing is added', async () => {
  const [b] = await buildIceServers(base({ CF_TURN_KEY_ID: 'K', CF_TURN_API_TOKEN: 'T' }), { fetchImpl: fakeFetch({}) });
  assert.equal(b.length, 1);
});

test('Cloudflare needs both key and token; otherwise the fixed TURN settings are used', async () => {
  const f = fakeFetch({});
  const [b] = await buildIceServers(base({ CF_TURN_KEY_ID: 'K', TURN_URLS: 'turn:x:1', TURN_USERNAME: 'u', TURN_CREDENTIAL: 'c' }), { fetchImpl: f });
  assert.equal(f.calls.length, 0);
  assert.equal(b[1].urls[0], 'turn:x:1');
});
