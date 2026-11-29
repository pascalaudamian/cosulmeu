import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import type { Express } from 'express';

process.env.NODE_ENV = 'test';
process.env.COSUL_MEU_ISOLATED_TEST = '1';

import {
  computeEanCheckDigit,
  detectSuggestedBarcodeFormat,
  encodeBarcode,
  isValidEan13,
  isValidEan8,
  MAJOR_LOYALTY_SUPERMARKETS,
  validateBarcodeInput
} from '../src/utils/barcodeGenerator.js';
import { StorageService } from '../src/services/StorageService.js';

describe('Carduri de fidelitate în profilul utilizatorului (coduri de bare & API RLS)', () => {
  let app: Express;
  let server: http.Server;
  let baseUrl = '';

  const origFetch = global.fetch;
  const origSupabaseUrl = process.env.SUPABASE_URL;
  const origSupabaseAnon = process.env.SUPABASE_ANON_KEY;

  const userAId = '00000000-0000-4000-8000-00000000aa11';
  const userBId = '00000000-0000-4000-8000-00000000bb22';
  const profilesStore: Record<string, { id: string; preferences: Record<string, any> }> = {
    [userAId]: {
      id: userAId,
      preferences: {
        monthlySavingsGoal: 400,
        preferredStores: ['lidl', 'kaufland'],
        useLoyaltyCards: true
      }
    },
    [userBId]: {
      id: userBId,
      preferences: {
        monthlySavingsGoal: 250,
        preferredStores: ['penny'],
        loyaltyCards: []
      }
    }
  };

  before(async () => {
    process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://example.supabase.co';
    process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'anon-test-key';

    global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (!urlStr.includes('supabase.co')) {
        return origFetch(input, init);
      }

      const method = (init?.method || 'GET').toUpperCase();
      const headers = new Headers(init?.headers || {});
      const authHeader = headers.get('Authorization') || headers.get('authorization') || '';

      if (urlStr.includes('/auth/v1/user')) {
        if (authHeader.includes('token-loyalty-a')) {
          return new Response(JSON.stringify({ id: userAId, email: 'loyalty-a@example.com' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        if (authHeader.includes('token-loyalty-b')) {
          return new Response(JSON.stringify({ id: userBId, email: 'loyalty-b@example.com' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({ message: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      const actingUserId = authHeader.includes('token-loyalty-b')
        ? userBId
        : authHeader.includes('token-loyalty-a')
          ? userAId
          : null;

      if (!actingUserId) {
        return new Response(JSON.stringify({ message: 'Forbidden' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      if (urlStr.includes('/rest/v1/profiles')) {
        if (method === 'POST' || method === 'PATCH') {
          const raw = init?.body ? JSON.parse(String(init.body)) : {};
          const row = Array.isArray(raw) ? raw[0] : raw;
          if (row?.id && row.id !== actingUserId) {
            return new Response(JSON.stringify({ message: 'RLS violation' }), {
              status: 403,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          profilesStore[actingUserId] = {
            id: actingUserId,
            preferences: row?.preferences || profilesStore[actingUserId]?.preferences || {}
          };
          return new Response(JSON.stringify(profilesStore[actingUserId]), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          });
        }

        return new Response(JSON.stringify(profilesStore[actingUserId] || null), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }) as typeof fetch;

    const mod = await import('../server.js');
    app = mod.app;
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  after(async () => {
    global.fetch = origFetch;
    if (origSupabaseUrl === undefined) delete process.env.SUPABASE_URL;
    else process.env.SUPABASE_URL = origSupabaseUrl;
    if (origSupabaseAnon === undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY = origSupabaseAnon;

    StorageService.resetAllData();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('1. Validare și codificare standard EAN-13, EAN-8, Code 128 și ITF', () => {
    // Preseturi supermarketuri principale disponibile
    assert.ok(MAJOR_LOYALTY_SUPERMARKETS.length >= 8);
    assert.ok(MAJOR_LOYALTY_SUPERMARKETS.some(s => s.retailerId === 'lidl'));
    assert.ok(MAJOR_LOYALTY_SUPERMARKETS.some(s => s.retailerId === 'kaufland'));
    assert.ok(MAJOR_LOYALTY_SUPERMARKETS.some(s => s.retailerId === 'carrefour'));
    assert.ok(MAJOR_LOYALTY_SUPERMARKETS.some(s => s.retailerId === 'penny'));

    // EAN-13 valid (ex: 5941014002343)
    const ean13Check = computeEanCheckDigit('594101400234');
    const validEan13 = `594101400234${ean13Check}`;
    assert.strictEqual(isValidEan13(validEan13), true);
    assert.strictEqual(detectSuggestedBarcodeFormat(validEan13), 'EAN13');

    const encodedEan13 = encodeBarcode(validEan13, 'AUTO');
    assert.strictEqual(encodedEan13.validation.valid, true);
    assert.strictEqual(encodedEan13.encoded?.format, 'EAN13');
    assert.strictEqual(encodedEan13.encoded?.contentWidthModules, 95);
    assert.ok((encodedEan13.encoded?.bars.length || 0) >= 20);

    // EAN-13 cu cifră de control invalidă -> respins explicit când format='EAN13'
    const badDigit = (ean13Check + 1) % 10;
    const badEan13 = `594101400234${badDigit}`;
    const badEanRes = validateBarcodeInput(badEan13, 'EAN13');
    assert.strictEqual(badEanRes.valid, false);
    assert.ok(badEanRes.error?.includes('Cifra de control EAN-13'));

    // EAN-8 valid
    const ean8Check = computeEanCheckDigit('9638507');
    const validEan8 = `9638507${ean8Check}`;
    assert.strictEqual(isValidEan8(validEan8), true);
    const encodedEan8 = encodeBarcode(validEan8, 'AUTO');
    assert.strictEqual(encodedEan8.encoded?.format, 'EAN8');
    assert.strictEqual(encodedEan8.encoded?.contentWidthModules, 67);

    // Code 128 compact numeric (Start C) & alphanumeric (Start B)
    const c128Num = encodeBarcode('7770012345678901', 'CODE128');
    assert.strictEqual(c128Num.validation.valid, true);
    assert.strictEqual(c128Num.encoded?.format, 'CODE128');
    assert.ok((c128Num.encoded?.bars.length || 0) > 10);

    const c128Alpha = encodeBarcode('MYCLUB-99412A', 'CODE128');
    assert.strictEqual(c128Alpha.validation.valid, true);
    assert.strictEqual(c128Alpha.encoded?.format, 'CODE128');

    // ITF (Interleaved 2 of 5) valid vs odd length rejected
    const itfOk = encodeBarcode('12345678901234', 'ITF');
    assert.strictEqual(itfOk.validation.valid, true);
    assert.strictEqual(itfOk.encoded?.format, 'ITF');
    const itfOdd = validateBarcodeInput('12345', 'ITF');
    assert.strictEqual(itfOdd.valid, false);
  });

  it('2. StorageService păstrează cardurile de fidelitate în profilul local', () => {
    StorageService.resetAllData();
    const initial = StorageService.getUserProfile();
    assert.deepStrictEqual(initial.loyaltyCards, []);

    const ean13 = `594101400234${computeEanCheckDigit('594101400234')}`;
    StorageService.saveUserProfile({
      ...initial,
      useLoyaltyCards: true,
      loyaltyCards: [
        {
          id: 'lc-local-1',
          retailerId: 'kaufland',
          retailerName: 'Kaufland',
          cardName: 'Kaufland Card',
          barcodeValue: ean13,
          barcodeFormat: 'EAN13',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      ]
    });

    const reloaded = StorageService.getUserProfile();
    assert.strictEqual(reloaded.loyaltyCards?.length, 1);
    assert.strictEqual(reloaded.loyaltyCards?.[0].cardName, 'Kaufland Card');
    assert.strictEqual(reloaded.loyaltyCards?.[0].barcodeValue, ean13);
  });

  it('3. API /api/user/loyalty-cards impune autentificare 401, validare Zod 400, persistență și izolare între utilizatori', async () => {
    // 3a. Neautorizat -> 401
    const unauthGet = await origFetch(`${baseUrl}/api/user/loyalty-cards`);
    assert.strictEqual(unauthGet.status, 401);

    const unauthPost = await origFetch(`${baseUrl}/api/user/loyalty-cards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        retailerId: 'lidl',
        retailerName: 'Lidl',
        cardName: 'Lidl Plus',
        barcodeValue: '1234567890',
        barcodeFormat: 'CODE128'
      })
    });
    assert.strictEqual(unauthPost.status, 401);

    // 3b. Cod EAN-13 invalid -> 400
    const badCheckDigit = (computeEanCheckDigit('594101400234') + 1) % 10;
    const badPost = await origFetch(`${baseUrl}/api/user/loyalty-cards`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-loyalty-a'
      },
      body: JSON.stringify({
        retailerId: 'kaufland',
        retailerName: 'Kaufland',
        cardName: 'Kaufland Card',
        barcodeValue: `594101400234${badCheckDigit}`,
        barcodeFormat: 'EAN13'
      })
    });
    assert.strictEqual(badPost.status, 400);

    // 3c. User A salvează 2 carduri (Lidl Code128 + Penny EAN13) păstrând preferințele existente
    const postLidl = await origFetch(`${baseUrl}/api/user/loyalty-cards`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-loyalty-a'
      },
      body: JSON.stringify({
        retailerId: 'lidl',
        retailerName: 'Lidl',
        cardName: 'Lidl Plus',
        barcodeValue: '9988776655443322',
        barcodeFormat: 'AUTO',
        notes: 'Card principal'
      })
    });
    assert.strictEqual(postLidl.status, 200);
    const lidlJson = await postLidl.json() as any;
    assert.strictEqual(lidlJson.success, true);
    assert.strictEqual(lidlJson.card.barcodeFormat, 'CODE128');
    assert.strictEqual(lidlJson.cards.length, 1);

    const pennyEan = `594999900012${computeEanCheckDigit('594999900012')}`;
    const postPenny = await origFetch(`${baseUrl}/api/user/loyalty-cards`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer token-loyalty-a'
      },
      body: JSON.stringify({
        retailerId: 'penny',
        retailerName: 'Penny',
        cardName: 'PENNY Card',
        barcodeValue: pennyEan,
        barcodeFormat: 'AUTO'
      })
    });
    assert.strictEqual(postPenny.status, 200);
    const pennyJson = await postPenny.json() as any;
    assert.strictEqual(pennyJson.card.barcodeFormat, 'EAN13');
    assert.strictEqual(pennyJson.cards.length, 2);

    // Preferințele anterioare ale User A sunt neatinse
    assert.strictEqual(profilesStore[userAId].preferences.monthlySavingsGoal, 400);
    assert.deepStrictEqual(profilesStore[userAId].preferences.preferredStores, ['lidl', 'kaufland']);

    // 3d. User B vede doar lista lui goală, nu cardurile User A
    const getUserB = await origFetch(`${baseUrl}/api/user/loyalty-cards`, {
      headers: { Authorization: 'Bearer token-loyalty-b' }
    });
    assert.strictEqual(getUserB.status, 200);
    const userBJson = await getUserB.json() as any;
    assert.deepStrictEqual(userBJson.cards, []);

    // 3e. User A șterge unul dintre carduri
    const delRes = await origFetch(`${baseUrl}/api/user/loyalty-cards/${encodeURIComponent(lidlJson.card.id)}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token-loyalty-a' }
    });
    assert.strictEqual(delRes.status, 200);
    const delJson = await delRes.json() as any;
    assert.strictEqual(delJson.cards.length, 1);
    assert.strictEqual(delJson.cards[0].retailerId, 'penny');
  });
});
