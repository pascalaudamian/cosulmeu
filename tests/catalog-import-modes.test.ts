// tests/catalog-import-modes.test.ts
// Teste integrate (izolate în memorie, fără rețea externă sau modificarea DB reale) pentru:
// 1. Parsare & Import HTML (JSON-LD, __NEXT_DATA__, prețuri cu <sup>, tabele)
// 2. Parsare & Descoperire API / JSON (array, nested objects, VTEX)
// 3. Parsare PDF & detecție magic bytes %PDF-
// 4. Upload direct revistă retailer (/api/admin/catalog-importer/upload + /api/admin/sources/:id/import)
// 5. Import direct pagini web retailer & URL public (/api/admin/import/run-webpage/:retailerId + /api/admin/catalog-importer/import-url) + protecție SSRF
// 6. Eliminare restricții artificiale pe Profi & Metro + metrici operaționale dinamice

import 'dotenv/config';
process.env.NODE_ENV = 'test';
process.env.COSUL_MEU_ISOLATED_TEST = '1';

import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it, before, after, afterEach } from 'node:test';
import type { Express } from 'express';

import { CatalogParserEngine } from '../src/indexing/catalog/CatalogParserEngine.ts';
import { CatalogSourceDiscovery } from '../src/indexing/catalog/CatalogSourceDiscovery.ts';
import { CatalogDownloader, type RequestTransport } from '../src/indexing/catalog/CatalogDownloader.ts';
import { CatalogStagingManager } from '../src/indexing/catalog/CatalogStagingManager.ts';
import { StorageService } from '../src/services/StorageService.ts';
import { DatabaseService } from '../src/db/index.ts';
import type { CatalogSource } from '../src/indexing/catalog/catalogTypes.ts';

interface MockHttpReply {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer | string;
}

function createMockTransport(resolver: (urlPath: string, hostname: string) => MockHttpReply): RequestTransport {
  const makeRequestFn = (protocolDefault: 'http:' | 'https:') => {
    return ((options: any, cb?: (res: any) => void) => {
      const req = new EventEmitter() as any;
      req.destroyed = false;
      req.destroy = () => {
        req.destroyed = true;
      };
      req.end = () => {
        const finalize = (err: any, addressOrList: any, family?: number) => {
          if (err) {
            req.emit('error', err);
            return;
          }
          const pinned = Array.isArray(addressOrList)
            ? addressOrList[0]
            : { address: addressOrList, family: family || 4 };
          const socket = new EventEmitter() as any;
          socket.remoteAddress = pinned.address;
          socket.destroyed = false;
          socket.destroy = () => {
            socket.destroyed = true;
          };
          req.socket = socket;
          req.emit('socket', socket);
          socket.emit('connect');

          const reply = resolver(options.path || '/', options.hostname || 'example.ro');
          const res = new PassThrough() as any;
          res.statusCode = reply.statusCode;
          res.statusMessage = 'OK';
          res.headers = Object.fromEntries(
            Object.entries(reply.headers).map(([k, v]) => [k.toLowerCase(), v])
          );
          res.socket = socket;
          if (cb) cb(res);
          const buf = Buffer.isBuffer(reply.body) ? reply.body : Buffer.from(reply.body, 'utf-8');
          res.end(buf);
        };

        if (typeof options.lookup === 'function') {
          options.lookup(options.hostname, { all: true }, finalize);
        } else {
          finalize(null, [{ address: '93.184.216.34', family: 4 }]);
        }
      };
      return req;
    }) as any;
  };

  return {
    httpRequest: makeRequestFn('http:'),
    httpsRequest: makeRequestFn('https:')
  };
}

/** Construiește un PDF minimal valid (%PDF-1.4) cu conținut text comprimat/necomprimat recunoscut de pdf-parse */
function buildMinimalValidPdf(lines: string[]): Buffer {
  const escapedText = lines
    .map((line, i) => `(${line.replace(/[()\\]/g, '\\$&')}) Tj ${i < lines.length - 1 ? '0 -18 Td' : ''}`)
    .join('\n');
  const streamContent = `BT\n/F1 12 Tf\n50 750 Td\n${escapedText}\nET`;

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf-8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
  ];

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, 'utf-8'));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, 'utf-8');
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(body + xref + trailer, 'utf-8');
}

describe('Moduri complete de import și scraping oferte (HTML, PDF, API/JSON, Upload Revistă, Pagini Web)', () => {
  let app: Express;
  let adminKey = '';
  let server: http.Server;
  let baseUrl = '';

  const origDnsLookup = CatalogDownloader.dnsLookup;
  const origTransport = CatalogDownloader.requestTransport;

  before(async () => {
    const serverMod = await import('../server.ts');
    app = serverMod.app;
    adminKey = serverMod.ADMIN_API_KEY;
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr !== 'string') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterEach(() => {
    CatalogDownloader.dnsLookup = origDnsLookup;
    CatalogDownloader.requestTransport = origTransport;
  });

  after(async () => {
    if (server) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('1. HTML mode: extrage oferte din JSON-LD, __NEXT_DATA__, prețuri cu <sup> și rânduri <table>', async () => {
    const html = `<!DOCTYPE html>
    <html>
      <head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Product",
            "name": "Unt de masă 82% 200g",
            "brand": "Pilos",
            "offers": { "price": "9.49", "priceCurrency": "RON" }
          }
        </script>
        <script id="__NEXT_DATA__" type="application/json">
          {
            "props": {
              "pageProps": {
                "offers": [
                  { "title": "Cașcaval Clasic 300g", "brand": "Napolact", "price": 14.99, "oldPrice": 18.99 }
                ]
              }
            }
          }
        </script>
      </head>
      <body>
        <div class="product-card">
          <h3>Ulei de floarea soarelui 1L</h3>
          <span class="price">6<sup>79</sup> lei</span>
        </div>
        <table>
          <tr><td>Zahăr alb cristal 1kg</td><td>4,59 lei</td></tr>
        </table>
      </body>
    </html>`;

    const res = await CatalogParserEngine.parseCatalog(html, 'html', 'profi', 'https://www.profi.ro/oferte');
    assert.strictEqual(res.success, true);
    assert.ok(res.offers.length >= 4, `Trebuia să extragă minim 4 oferte HTML (extrase: ${res.offers.length})`);

    const ulei = res.offers.find(o => o.rawTitle.includes('Ulei'));
    assert.ok(ulei, 'Oferta cu preț <sup>6<sup>79</sup> lei</sup> trebuie extrasă');
    assert.strictEqual(ulei.effectivePrice, 6.79);

    const zahar = res.offers.find(o => o.rawTitle.includes('Zahăr'));
    assert.ok(zahar, 'Oferta din tabel <table> trebuie extrasă');
    assert.strictEqual(zahar.effectivePrice, 4.59);

    const cascaval = res.offers.find(o => o.rawTitle.includes('Cașcaval'));
    assert.ok(cascaval, 'Oferta din __NEXT_DATA__ trebuie extrasă');
    assert.strictEqual(cascaval.effectivePrice, 14.99);
    assert.strictEqual(cascaval.normalPrice, 18.99);
  });

  it('2. API / JSON mode: descoperirea păstrează formatul "api" și parseCatalog procesează JSON structurat și VTEX', async () => {
    const apiSource: CatalogSource = {
      id: 'src-test-api-profi',
      retailerId: 'profi',
      retailerName: 'Profi',
      name: 'Feed API Oferte Profi',
      catalogUrl: 'https://api.profi.ro/v1/catalog-offers',
      format: 'api',
      status: 'active',
      updateFrequencyDays: 1,
      authRequired: false,
      legalStatusNotice: 'Feed API configurat de admin.'
    };

    const docs = await CatalogSourceDiscovery.discoverDocumentsForSource(apiSource, {
      websiteUrl: 'https://www.profi.ro'
    });
    assert.ok(docs.length >= 1);
    assert.strictEqual(docs[0].format, 'api');
    assert.strictEqual(docs[0].documentUrl, 'https://api.profi.ro/v1/catalog-offers');

    const jsonPayload = JSON.stringify({
      data: {
        items: [
          {
            productName: 'Lapte proaspăt 3.5% 1L',
            brand: 'Zuzu',
            price: 6.49,
            oldPrice: 7.99,
            unit: '1l'
          },
          {
            title: 'Bere blondă doză 0.5L',
            brand: 'Ursus',
            promoPrice: 3.99,
            normalPrice: 4.99
          }
        ]
      }
    });

    const parsed = await CatalogParserEngine.parseCatalog(jsonPayload, 'api', 'profi', 'https://api.profi.ro/v1/catalog-offers');
    assert.strictEqual(parsed.success, true);
    assert.strictEqual(parsed.format, 'api');
    assert.strictEqual(parsed.offers.length, 2);
    assert.strictEqual(parsed.offers[0].effectivePrice, 6.49);
    assert.strictEqual(parsed.offers[0].normalPrice, 7.99);
    assert.strictEqual(parsed.offers[1].effectivePrice, 3.99);
  });

  it('3. PDF mode: detectează automat magic bytes %PDF- și parsează revistă PDF', async () => {
    const pdfBuffer = buildMinimalValidPdf([
      'Catalog Oferte Saptamanale Metro',
      'Cafea boabe Lavazza Crema 1kg 64,99 lei',
      'Ulei de masline extravirgin 750ml 34,90 lei'
    ]);

    // Chiar dacă formatul inițial declarat e "html", magic bytes %PDF- trebuie să activeze parserul PDF
    const parsed = await CatalogParserEngine.parseCatalog(pdfBuffer, 'html', 'metro');
    assert.strictEqual(parsed.format, 'pdf');
    assert.strictEqual(parsed.success, true);
    assert.ok(parsed.offers.length >= 2, `Trebuia să extragă minim 2 oferte din PDF (extrase: ${parsed.offers.length})`);

    // Buffer PDF corupt fără text nu trebuie să emită artefacte binare PDF ca oferte
    const corruptPdf = Buffer.from('%PDF-1.4\n\x00\x01\x02endobj\n%%EOF', 'utf-8');
    const corruptParsed = await CatalogParserEngine.parseCatalog(corruptPdf, 'pdf', 'metro');
    assert.strictEqual(corruptParsed.offers.length, 0);
  });

  it('4. Upload direct revistă retailer: POST /api/admin/catalog-importer/upload & /api/admin/sources/:id/import', async () => {
    // 4a. Acces neautorizat -> 401
    const unauthRes = await fetch(`${baseUrl}/api/admin/catalog-importer/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        retailerId: 'profi',
        fileName: 'revista.html',
        contentText: '<div></div>'
      })
    });
    assert.strictEqual(unauthRes.status, 401);

    // 4b. Base64 invalid -> 400
    const badB64Res = await fetch(`${baseUrl}/api/admin/catalog-importer/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminKey}`
      },
      body: JSON.stringify({
        retailerId: 'profi',
        fileName: 'corupt.pdf',
        contentBase64: '!!!nu-este-base64!!!',
        format: 'pdf'
      })
    });
    assert.strictEqual(badB64Res.status, 400);

    // 4c. Upload PDF real codificat base64 cu format='auto'
    const pdfBuf = buildMinimalValidPdf([
      'Revista Profi Saptamana Aceasta',
      'Paine alba feliata Vel Pitar 500g 4,49 lei',
      'Smantana 20% grasime 400g 6,99 lei'
    ]);
    const pdfUploadRes = await fetch(`${baseUrl}/api/admin/catalog-importer/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminKey}`
      },
      body: JSON.stringify({
        retailerId: 'profi',
        fileName: 'revista-profi-mai.pdf',
        contentBase64: pdfBuf.toString('base64'),
        format: 'auto',
        title: 'Revistă Profi Test PDF'
      })
    });
    assert.strictEqual(pdfUploadRes.status, 200);
    const pdfJson = await pdfUploadRes.json() as any;
    assert.strictEqual(pdfJson.success, true);
    assert.strictEqual(pdfJson.usedFormat, 'pdf');
    assert.ok(pdfJson.totalExtracted >= 2);

    // 4d. Upload API/JSON pe /api/admin/sources/:sourceId/import cu format='api'
    const apiImportRes = await fetch(`${baseUrl}/api/admin/sources/src-metro-api/import`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminKey}`
      },
      body: JSON.stringify({
        storeId: 'metro',
        format: 'api',
        content: JSON.stringify({
          offers: [
            { title: 'Făină albă 000 1kg', brand: 'Băneasa', price: 3.49 },
            { title: 'Paste Penne Rigate 500g', brand: 'Barilla', price: 7.29 }
          ]
        })
      })
    });
    assert.strictEqual(apiImportRes.status, 200);
    const apiJson = await apiImportRes.json() as any;
    assert.strictEqual(apiJson.success, true);
    assert.strictEqual(apiJson.usedFormat, 'api');
    assert.strictEqual(apiJson.recordsImported, 2);

    const staged = StorageService.getCatalogExtractedOffers();
    assert.ok(staged.some(o => o.retailerId === 'profi' && o.rawTitle.includes('Vel Pitar')));
    assert.ok(staged.some(o => o.retailerId === 'metro' && o.rawTitle.includes('Paste Penne Rigate') && o.rawBrand === 'Barilla'));
  });

  it('5. Import direct pagină web retailer & URL public (inclusiv crawl subpagini și blocare SSRF)', async () => {
    // 5a. Blocare SSRF pe /api/admin/catalog-importer/import-url
    const ssrfRes = await fetch(`${baseUrl}/api/admin/catalog-importer/import-url`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminKey}`
      },
      body: JSON.stringify({
        retailerId: 'profi',
        url: 'http://169.254.169.254/latest/meta-data/',
        format: 'html'
      })
    });
    assert.strictEqual(ssrfRes.status, 400);

    // 5b. Import direct URL cu urmărire automată subpagină promoțională (/oferte-saptamanale)
    CatalogDownloader.dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    CatalogDownloader.requestTransport = createMockTransport((urlPath) => {
      if (urlPath.includes('oferte-saptamanale')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `<html><body>
            <div class="product-card"><h3>Pulpe de pui dezosate 1kg</h3><span class="price">18,99 lei</span></div>
            <div class="product-card"><h3>Brânză telemea vacă 400g</h3><span class="price">15,49 lei</span></div>
          </body></html>`
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<html><body>
          <h1>Profi România</h1>
          <a href="/oferte-saptamanale">Vezi ofertele săptămânale</a>
        </body></html>`
      };
    });

    const urlRes = await fetch(`${baseUrl}/api/admin/catalog-importer/import-url`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminKey}`
      },
      body: JSON.stringify({
        retailerId: 'profi',
        url: 'https://www.profi.ro/',
        format: 'auto',
        followLinks: true
      })
    });
    assert.strictEqual(urlRes.status, 200);
    const urlJson = await urlRes.json() as any;
    assert.strictEqual(urlJson.success, true);
    assert.ok(urlJson.resolvedUrl.includes('oferte-saptamanale'), 'Trebuia să urmărească automat subpagina /oferte-saptamanale');
    assert.strictEqual(urlJson.totalExtracted, 2);

    // 5c. Import direct pagină web retailer: POST /api/admin/import/run-webpage/metro
    CatalogDownloader.requestTransport = createMockTransport((urlPath) => {
      if (urlPath.includes('promotii-b2b')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: `<html><body>
            <div class="product-card"><h3>Detergent capsule 40 buc</h3><span class="price">49,99 lei</span></div>
          </body></html>`
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: `<html><body><a href="/promotii-b2b">Promoții Metro</a></body></html>`
      };
    });

    const webRes = await fetch(`${baseUrl}/api/admin/import/run-webpage/metro`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminKey}`
      },
      body: JSON.stringify({
        customUrl: 'https://www.metro.ro/',
        autoPublish: false
      })
    });
    assert.strictEqual(webRes.status, 200);
    const webJson = await webRes.json() as any;
    assert.strictEqual(webJson.success, true);
    assert.strictEqual(webJson.result.totalExtracted, 1);

    // 5d. Metricile operaționale nu mai marchează Profi și Metro drept blocate implicit
    const metrics = await DatabaseService.getOperationalMetrics();
    assert.strictEqual(metrics.blockedSourcesCount, 0);
    assert.strictEqual(metrics.activeRetailersCount, 8);
  });
});
