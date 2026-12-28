import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { env } from '../src/config/env.js';
import { api, bearer, signUp, startDatabase, stopDatabase, type Session } from './helpers.js';

/**
 * Google Maps on every company's maps (#391). KB Trucking could not find a customer's site on the free map, which
 * shows no business names; the platform's one Google key gives every company Google's map and satellite.
 */
let owner: Session;
before(async () => {
  await startDatabase();
  owner = await signUp('Owner');
});
after(stopDatabase);

describe('maps', () => {
  test('without a Google key the screens are told to draw the free map', async () => {
    const saved = env.GOOGLE_MAPS_BROWSER_KEY;
    env.GOOGLE_MAPS_BROWSER_KEY = undefined;
    try {
      const res = await api().get('/api/v1/meta/maps').set(bearer(owner)).expect(200);
      assert.deepEqual(res.body.data, { google: null });
    } finally { env.GOOGLE_MAPS_BROWSER_KEY = saved; }
  });

  test("with the platform's key every signed-in person gets it for Google's tiles; nobody signed out does", async () => {
    const saved = env.GOOGLE_MAPS_BROWSER_KEY;
    env.GOOGLE_MAPS_BROWSER_KEY = 'AIzaTestKeyForMapTiles0123456789';
    try {
      const res = await api().get('/api/v1/meta/maps').set(bearer(owner)).expect(200);
      assert.deepEqual(res.body.data, { google: { key: 'AIzaTestKeyForMapTiles0123456789' } });
      await api().get('/api/v1/meta/maps').expect(401);
    } finally { env.GOOGLE_MAPS_BROWSER_KEY = saved; }
  });

  test("web pages may load Google's tiles and send only the site's origin; API answers still send no referrer", async () => {
    const page = await api().get('/');
    const policy = String(page.headers['content-security-policy']);
    assert.match(policy, /img-src [^;]*https:\/\/tile\.googleapis\.com/);
    assert.match(policy, /connect-src [^;]*https:\/\/tile\.googleapis\.com/);
    assert.equal(page.headers['referrer-policy'], 'strict-origin-when-cross-origin');
    const answer = await api().get('/api/v1/meta/maps').set(bearer(owner));
    assert.equal(answer.headers['referrer-policy'], 'no-referrer');
  });
});
