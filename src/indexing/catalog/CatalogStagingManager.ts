// src/indexing/catalog/CatalogStagingManager.ts
// Manager complet pentru descărcare, parsare, deduplicare, potrivire, staging și publicare oferte de catalog

import crypto from 'crypto';
import * as cheerio from 'cheerio';
import {
  CatalogDocument,
  CatalogExtractedOffer,
  CatalogFormat,
  CatalogImportRun,
  CatalogImportError,
  CatalogSource
} from './catalogTypes.js';
import { CatalogDownloader } from './CatalogDownloader.js';
import { CatalogParserEngine, ParseResult, RawParsedOffer } from './CatalogParserEngine.js';
import { ProductMatcher } from '../../services/ProductMatcher.js';
import { StorageService } from '../../services/StorageService.js';
import { DatabaseService, isPostgresConfigured, getPool } from '../../db/index.js';
import { Product, ProductOffer, PriceObservation, UnitType, Store } from '../../types.js';
import { PriceQualityMonitor } from '../PriceQualityMonitor.js';
import { mapRetailerCategoryToStandard } from '../../data/categories.js';
import { STORES } from '../../data/mockData.js';
import { CatalogSourceDiscovery } from './CatalogSourceDiscovery.js';
import { validatePublicHttpUrl } from '../../utils/urlSecurity.js';
import { PriceExtractor } from './PriceExtractor.js';
import {
  buildCanonicalAliasIndex,
  type CanonicalAliasIndex,
  resolveCanonicalProductDetail
} from '../../services/ProductIdentityService.js';
import {
  normalizeBrand,
  normalizeQuantityAndMultipack,
  normalizeTitleAndVariants,
  validateAndNormalizeBarcode
} from '../../services/ProductNormalizationService.js';

function sanitizeImageUrl(url?: string): string | undefined {
  if (!url || !url.trim()) return undefined;
  const trimmed = url.trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  const safety = validatePublicHttpUrl(trimmed.startsWith('//') ? `https:${trimmed}` : trimmed);
  if (!safety.safe || !safety.normalizedUrl) return undefined;
  try {
    if (new URL(safety.normalizedUrl).pathname.toLowerCase().endsWith('.svg')) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return safety.normalizedUrl;
}

export interface PublishPreviewItem {
  id: string;
  title: string;
  price: number;
  normalPrice: number;
  promoPrice?: number;
  loyaltyPrice?: number;
  discountPercentage?: number;
  retailerId: string;
  retailerName: string;
  brand?: string;
  ean?: string;
  retailerSku?: string;
  packageQuantity?: number;
  packageUnit?: string;
  imageUrl?: string;
  matchedProductId?: string;
  matchedProductName?: string;
  canonicalStatus: 'PRODUS NOU' | 'PRODUS EXISTENT';
  offerAction: 'OFERTĂ NOUĂ' | 'OFERTĂ ACTUALIZATĂ' | 'PREȚ MODIFICAT' | 'FĂRĂ SCHIMBĂRI';
  stagingStatus: string;
  documentId?: string;
  documentTitle?: string;
  documentUrl?: string;
  validUntil?: string;
  isNewProduct: boolean;
  confidenceStatus?: 'confident' | 'unconfident';
  canonicalReferenceIssue?: string;
}

export interface PublishPreviewRejectedItem {
  id: string;
  title: string;
  originalMatchedProductId?: string;
  confidenceStatus: 'unconfident';
  error: string;
}

export interface PublishPreviewData {
  toPublishCount: number;
  newProductsCount: number;
  existingUpdatedCount: number;
  unchangedProductsCount: number;
  newOffersCount: number;
  updatedOffersCount: number;
  existingOffersCount: number;
  priceChangesCount: number;
  itemsWithoutPriceCount: number;
  needsReviewCount: number;
  retailersInvolved: string[];
  items: PublishPreviewItem[];
  sampleItems: PublishPreviewItem[];
  rejectedItems?: PublishPreviewRejectedItem[];
  eligibleOfferIds: string[];
  cleanupOfferIds: string[];
  previewSnapshotHash: string;
  generatedAt: string;
  errors: string[];
}

export class CatalogStagingManager {
  private static computePreviewSnapshotHash(offers: CatalogExtractedOffer[]): string {
    const signature = offers
      .map(o => [
        o.id,
        String(o.stagingStatus || '').toUpperCase(),
        Number(o.effectivePrice || 0).toFixed(2),
        Number(o.normalPrice || 0).toFixed(2),
        o.matchedProductId || '',
        o.validUntil || '',
        o.updatedAt || ''
      ].join(':'))
      .sort()
      .join('|');
    return crypto.createHash('sha256').update(signature).digest('hex');
  }

  private static extractDomain(url?: string): string | null {
    if (!url) return null;
    try {
      return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    } catch {
      return null;
    }
  }

  private static async resolveStoreWebsiteUrl(retailerId: string): Promise<{ name: string; websiteUrl?: string }> {
    const localFallback = STORES.find(s => s.id === retailerId);
    const localSaved = StorageService.getStores().find(s => s.id === retailerId);
    let dbStore: Store | undefined;
    try {
      const stores = await DatabaseService.getStores();
      dbStore = stores.find(s => s.id === retailerId);
    } catch {}
    const resolved = dbStore || localSaved || localFallback;
    return {
      name: resolved?.name || retailerId.toUpperCase(),
      websiteUrl: resolved?.officialUrl || resolved?.websiteUrl || localFallback?.officialUrl || localFallback?.websiteUrl
    };
  }

  private static detectEffectiveFormat(
    docFormat: CatalogFormat,
    contentType?: string,
    buf?: Buffer,
    fileName?: string
  ): CatalogFormat {
    if (buf && buf.length >= 5) {
      const pdfSig = buf.subarray(0, 16).toString('latin1').trimStart();
      if (pdfSig.startsWith('%PDF-')) {
        return 'pdf';
      }

      if (buf.length >= 12) {
        if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image';
        if (
          buf[0] === 0x89 &&
          buf[1] === 0x50 &&
          buf[2] === 0x4e &&
          buf[3] === 0x47 &&
          buf[4] === 0x0d &&
          buf[5] === 0x0a &&
          buf[6] === 0x1a &&
          buf[7] === 0x0a
        ) {
          return 'image';
        }
        const gifSig = buf.subarray(0, 6).toString('ascii');
        if (gifSig === 'GIF87a' || gifSig === 'GIF89a') return 'image';
        if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
          return 'image';
        }
        if (buf.subarray(4, 8).toString('ascii') === 'ftyp') {
          const brand = buf.subarray(8, 12).toString('ascii');
          if (brand === 'avif' || brand === 'avis' || brand === 'mif1' || brand === 'heic') return 'image';
        }
      }
    }

    const ct = (contentType || '').toLowerCase();
    const head = buf ? buf.subarray(0, 1024).toString('utf-8').trim().toLowerCase() : '';
    const ext = (fileName || '').toLowerCase().split('.').pop() || '';

    if (ct.includes('application/pdf') || ext === 'pdf') {
      if (head && !head.startsWith('%pdf') && (head.startsWith('<!doctype') || head.startsWith('<html') || head.includes('<body'))) {
        return 'html';
      }
      if (head && !head.startsWith('%pdf') && (head.startsWith('{') || head.startsWith('['))) {
        return 'api';
      }
      return 'pdf';
    }

    if (ct.startsWith('image/') || ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif'].includes(ext)) {
      return 'image';
    }

    if (ct.includes('application/json') || ct.includes('+json') || ext === 'json') {
      return docFormat === 'json' ? 'json' : 'api';
    }

    if (
      (head.startsWith('{') || head.startsWith('[')) &&
      !head.includes('<!doctype') &&
      !head.includes('<html')
    ) {
      return docFormat === 'json' ? 'json' : 'api';
    }

    if (ct.includes('text/html') || ct.includes('application/xhtml') || ext === 'html' || ext === 'htm') {
      return 'html';
    }

    if (head.startsWith('<!doctype') || head.startsWith('<html') || head.includes('<body')) {
      return 'html';
    }

    if ((ct.includes('xml') && !ct.includes('html')) || ext === 'xml' || head.startsWith('<?xml')) {
      return 'xml';
    }

    if (ct.includes('text/csv') || ct.includes('application/csv') || ext === 'csv') {
      return 'csv';
    }

    if (ext === 'xlsx' || ct.includes('spreadsheetml')) {
      return 'xlsx';
    }

    return docFormat;
  }

  private static getAcceptHeaderForFormat(format?: string): string {
    if (format === 'api' || format === 'json') {
      return 'application/json, text/plain, */*;q=0.8';
    }
    if (format === 'pdf') {
      return 'application/pdf, text/html, */*;q=0.8';
    }
    if (format === 'xml') {
      return 'application/xml, text/xml, */*;q=0.8';
    }
    if (format === 'csv') {
      return 'text/csv, text/plain, */*;q=0.8';
    }
    return 'text/html,application/xhtml+xml,application/xml,application/pdf,application/json,*/*;q=0.8';
  }

  private static extractSameOriginPromoLinks(html: string, baseUrl: string): { promoLinks: string[]; pdfLinks: string[] } {
    const promoLinks: string[] = [];
    const pdfLinks: string[] = [];
    try {
      const originHost = new URL(baseUrl).hostname.replace(/^www\./, '').toLowerCase();
      const baseNormalized = baseUrl.trim().replace(/\/+$/, '');
      const $ = cheerio.load(html);
      $('a[href], iframe[src], embed[src], [data-pdf], [data-url]').each((_, el) => {
        const rawHref = (
          $(el).attr('href') ||
          $(el).attr('src') ||
          $(el).attr('data-pdf') ||
          $(el).attr('data-url') ||
          ''
        ).trim();
        if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:')) {
          return;
        }
        try {
          const resolved = new URL(rawHref, baseUrl).toString();
          const resolvedNorm = resolved.replace(/\/+$/, '');
          if (resolvedNorm === baseNormalized) return;
          const safety = validatePublicHttpUrl(resolved);
          if (!safety.safe || !safety.normalizedUrl) return;
          const resolvedHost = new URL(safety.normalizedUrl).hostname.replace(/^www\./, '').toLowerCase();
          const isSameOrigin = resolvedHost === originHost || resolvedHost.endsWith(`.${originHost}`);
          if (/\.pdf(\?|$)/i.test(safety.normalizedUrl)) {
            if (!pdfLinks.includes(safety.normalizedUrl)) pdfLinks.push(safety.normalizedUrl);
          } else if (
            isSameOrigin &&
            /\/(oferte|promotii|reduceri|cataloage|super-pret|mega-promotia|revista|brosura|flyer|campaign|special)/i.test(safety.normalizedUrl)
          ) {
            if (!promoLinks.includes(safety.normalizedUrl)) promoLinks.push(safety.normalizedUrl);
          }
        } catch {}
      });
    } catch {}
    return { promoLinks, pdfLinks };
  }

  private static async ensureSyntheticSource(
    retailerId: string,
    sourceId: string,
    options: { name: string; catalogUrl: string; format: CatalogFormat; legalStatusNotice: string }
  ): Promise<CatalogSource> {
    const existingLocal = StorageService.getCatalogSources();
    const foundLocal = existingLocal.find(s => s.id === sourceId);
    if (foundLocal) {
      if (isPostgresConfigured()) {
        try {
          await DatabaseService.saveCatalogSource(foundLocal);
        } catch {}
      }
      return foundLocal;
    }

    if (isPostgresConfigured()) {
      try {
        const dbSources = await DatabaseService.getCatalogSources(retailerId);
        const foundDb = dbSources.find(s => s.id === sourceId);
        if (foundDb) {
          StorageService.saveCatalogSources([...existingLocal, foundDb]);
          return foundDb;
        }
      } catch {}
    }

    const storeInfo = await this.resolveStoreWebsiteUrl(retailerId);
    const source: CatalogSource = {
      id: sourceId,
      retailerId,
      retailerName: storeInfo.name,
      name: options.name,
      catalogUrl: options.catalogUrl,
      format: options.format,
      status: 'active',
      updateFrequencyDays: 7,
      authRequired: false,
      legalStatusNotice: options.legalStatusNotice
    };

    StorageService.saveCatalogSources([...existingLocal, source]);
    if (isPostgresConfigured()) {
      try {
        await DatabaseService.saveCatalogSource(source);
      } catch {}
    }
    return source;
  }

  private static async stageAndPersistOffers(params: {
    document: CatalogDocument;
    importRun: CatalogImportRun;
    parseRes: ParseResult;
    startTime: number;
    errors: string[];
    autoPublishValidated?: boolean;
    usedWebsiteFallback?: boolean;
    resolvedUrl: string;
  }): Promise<{ run: CatalogImportRun; offers: CatalogExtractedOffer[]; usedWebsiteFallback?: boolean; resolvedUrl?: string }> {
    const {
      document,
      importRun,
      parseRes,
      startTime,
      errors,
      autoPublishValidated,
      usedWebsiteFallback,
      resolvedUrl
    } = params;
    const runId = importRun.id;

    StorageService.updateCatalogDocument(document.id, {
      parseStatus: 'parsed',
      rawExtractedCount: parseRes.totalExtracted,
      ocrConfidence: parseRes.ocrConfidence,
      updatedAt: new Date().toISOString()
    });

    // 4. Staging, Validare și Asociere (Matching)
    const stagedOffers: CatalogExtractedOffer[] = [];
    let autoMatchedCount = 0;
    let needsReviewCount = 0;
    const nowIso = new Date().toISOString();

    const rawProductsForMatching = isPostgresConfigured()
      ? await DatabaseService.getProducts()
      : StorageService.getAllProducts();
    const matchAliasIndex = buildCanonicalAliasIndex(rawProductsForMatching);
    const productsForMatching = rawProductsForMatching.filter(p => {
      if (p.canonicalProductId) return false;
      const d = resolveCanonicalProductDetail(p.id, matchAliasIndex);
      return d.found && !d.cycleDetected && d.canonicalId === p.id;
    });

    for (let idx = 0; idx < parseRes.offers.length; idx++) {
      const raw = parseRes.offers[idx];
      const offerId = `stg-${crypto.createHash('sha256').update(`${document.retailerId}:${document.id}:${runId}:${idx + 1}`).digest('hex').slice(0, 48)}`;

      // Normalizare gramaj, brand, titlu și barcode Faza 1A (păstrând valorile brute raw* intacte)
      const { unitPrice, unitPriceMeasure, packageUnit, packageWeight, weight, volume, packageSize } = this.normalizePackaging(
        raw.packageQuantity,
        raw.packageUnit,
        raw.rawTitle,
        raw.effectivePrice
      );
      const brandNorm = normalizeBrand(raw.rawBrand, raw.rawTitle);
      const titleNorm = normalizeTitleAndVariants(raw.rawTitle);
      const pkgNorm = normalizeQuantityAndMultipack({
        rawTitle: raw.rawTitle,
        quantity: packageWeight,
        unit: packageUnit,
        barcode: raw.rawBarcode
      });
      const barcodeNorm = validateAndNormalizeBarcode(raw.rawBarcode);

      // Potrivire cu catalogul prin ProductMatcher
      const matchResult = ProductMatcher.matchProduct({
        rawName: raw.rawTitle,
        barcode: raw.rawBarcode,
        brand: raw.rawBrand,
        packageWeightOrVolume: pkgNorm.totalQuantity ?? packageWeight,
        packageUnit: pkgNorm.totalUnit ?? packageUnit,
        category: raw.rawCategory
      }, productsForMatching);

      const validationErrors: string[] = [];

      const priceCheck = PriceExtractor.validateOfferPrice({
        title: raw.rawTitle,
        normalPrice: raw.normalPrice,
        promoPrice: raw.promoPrice,
        loyaltyPrice: raw.loyaltyPrice,
        effectivePrice: raw.effectivePrice,
        unitPrice,
        packageQuantity: packageWeight,
        packageUnit,
        proofType: raw.priceProofType
      });

      if (priceCheck.reasons.length > 0) {
        validationErrors.push(...priceCheck.reasons);
      }
      if (raw.validUntil && raw.validUntil < nowIso.split('T')[0]) {
        validationErrors.push(`Ofertă expirată (valabilitate până la ${raw.validUntil}).`);
      }

      let stagingStatus: CatalogExtractedOffer['stagingStatus'] = 'NEEDS_REVIEW';
      let matchedProductId: string | undefined = undefined;
      let matchedProductName: string | undefined = undefined;

      if (priceCheck.status === 'INVALID' && (priceCheck.code === 'NOISE_OR_HEADER_TITLE' || priceCheck.code === 'QUANTITY_AS_PRICE')) {
        stagingStatus = 'REJECTED';
        needsReviewCount++;
      } else if (matchResult.matchedProduct && validationErrors.length === 0 && priceCheck.status === 'VALID') {
        matchedProductId = matchResult.matchedProduct.id;
        matchedProductName = matchResult.matchedProduct.name;

        // Dacă scorul de încredere este ridicat (>= 0.75), marcăm ca VALIDATED
        if (matchResult.confidence >= 0.75) {
          stagingStatus = 'VALIDATED';
          autoMatchedCount++;
        } else {
          stagingStatus = 'NEEDS_REVIEW';
          needsReviewCount++;
          validationErrors.push(`Încredere asociere sub pragul automat (${Math.round(matchResult.confidence * 100)}%).`);
        }
      } else {
        if (matchResult.matchedProduct) {
          matchedProductId = matchResult.matchedProduct.id;
          matchedProductName = matchResult.matchedProduct.name;
        }
        needsReviewCount++;
        if (!matchResult.matchedProduct) {
          validationErrors.push('Niciun produs echivalent identificat în catalogul unificat.');
        }
      }

      const staged: CatalogExtractedOffer = {
        id: offerId,
        runId,
        documentId: document.id,
        retailerId: document.retailerId,
        rawTitle: raw.rawTitle,
        rawBrand: raw.rawBrand,
        rawBarcode: raw.rawBarcode,
        retailerSku: raw.retailerSku,
        rawCategory: raw.rawCategory,
        normalPrice: raw.normalPrice,
        promoPrice: raw.promoPrice,
        loyaltyPrice: raw.loyaltyPrice,
        effectivePrice: raw.effectivePrice,
        currency: raw.currency || 'RON',
        packageQuantity: packageWeight,
        packageUnit,
        weight: raw.weight ?? weight,
        volume: raw.volume ?? volume,
        packageSize: raw.packageSize ?? packageSize,
        unitPrice,
        unitPriceMeasure,
        isPromo: raw.isPromo,
        promoDetails: raw.promoDetails,
        loyaltyCardRequired: Boolean(raw.loyaltyCardName || raw.loyaltyPrice),
        loyaltyCardName: raw.loyaltyCardName,
        validFrom: raw.validFrom || document.validFrom,
        validUntil: raw.validUntil || document.validUntil,
        imageUrl: sanitizeImageUrl(raw.imageUrl),
        catalogUrl: raw.catalogUrl,
        sourcePageUrl: raw.sourcePageUrl || document.sourcePageUrl,
        documentUrl: document.documentUrl,
        matchedProductId,
        matchedProductName,
        matchConfidence: matchResult.confidence,
        matchMethod: matchResult.matchedProduct ? matchResult.matchMethod : 'unmatched',
        stagingStatus,
        priceValidationStatus: priceCheck.status,
        priceValidationCode: priceCheck.code,
        priceProofType: raw.priceProofType,
        validationErrors: validationErrors.length > 0 ? validationErrors : undefined,
        normalizedBrand: brandNorm.normalizedBrand,
        brandQuality: brandNorm.brandQuality,
        brandConfidence: brandNorm.confidence,
        normalizedTitle: titleNorm.normalizedTitle,
        packCount: pkgNorm.packCount,
        unitPackageQuantity: pkgNorm.unitPackageQuantity,
        unitPackageUnit: pkgNorm.unitPackageUnit,
        packagingStructureKey: pkgNorm.packagingStructureKey,
        barcodeQuality: barcodeNorm.quality,
        barcodeEligibleForAutoMatch: barcodeNorm.isEligibleForAutoMatch,
        isVariableWeight: pkgNorm.isVariableWeight,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      stagedOffers.push(staged);
    }

    // Salvare oferte extrase în stocare
    StorageService.addCatalogExtractedOffers(stagedOffers);

    // Persistență în PostgreSQL înainte de autoPublish pentru ca statusul să fie consistent în DB
    if (isPostgresConfigured()) {
      await DatabaseService.saveCatalogDocument(document);
      await DatabaseService.saveCatalogImportRun(importRun);
      await DatabaseService.saveCatalogExtractedOffers(stagedOffers);
    }

    // 5. Publicare automată pentru ofertele validate (dacă este activată opțiunea)
    let publishedCount = 0;
    if (autoPublishValidated) {
      const validatedOfferIds = stagedOffers
        .filter(o => o.stagingStatus === 'VALIDATED')
        .map(o => o.id);

      if (validatedOfferIds.length > 0) {
        const pubResult = await this.publishValidatedOffers(validatedOfferIds);
        publishedCount = pubResult.publishedCount;
      }
    }

    // 6. Finalizare raport rulare
    importRun.status = 'completed';
    importRun.completedAt = new Date().toISOString();
    importRun.durationMs = Date.now() - startTime;
    importRun.totalRawExtracted = stagedOffers.length;
    importRun.autoMatchedCount = autoMatchedCount;
    importRun.needsReviewCount = needsReviewCount;
    importRun.publishedCount = publishedCount;
    importRun.errors = errors;

    StorageService.updateCatalogImportRun(runId, importRun);

    const updatedDoc = StorageService.updateCatalogDocument(document.id, {
      matchedCount: autoMatchedCount,
      validatedCount: stagedOffers.filter(o => o.stagingStatus === 'VALIDATED').length,
      publishedCount,
      updatedAt: new Date().toISOString()
    });

    if (isPostgresConfigured()) {
      if (updatedDoc) {
        await DatabaseService.saveCatalogDocument(updatedDoc);
      }
      await DatabaseService.saveCatalogImportRun(importRun);
    }

    return { run: importRun, offers: stagedOffers, usedWebsiteFallback, resolvedUrl };
  }

  /**
   * Execută fluxul complet de procesare pentru un document de catalog.
   * Dacă documentul/catalogul nu este disponibil sau nu returnează oferte,
   * încearcă automat sub-link-urile promoționale și fallback-ul pe pagina web oficială a retailerului.
   */
  static async executeImportForDocument(
    document: CatalogDocument,
    options: { autoPublishValidated?: boolean; websiteUrl?: string; disableSyntheticFallback?: boolean; followSubLinks?: boolean } = {}
  ): Promise<{ run: CatalogImportRun; offers: CatalogExtractedOffer[]; usedWebsiteFallback?: boolean; resolvedUrl?: string; error?: string }> {
    const startedAt = new Date().toISOString();
    const runId = `run-${document.retailerId}-${Date.now()}`;
    const startTime = Date.now();
    const errors: string[] = [];

    // 1. Inițializare rulare
    const importRun: CatalogImportRun = {
      id: runId,
      documentId: document.id,
      sourceId: document.sourceId,
      retailerId: document.retailerId,
      startedAt,
      status: 'running',
      totalRawExtracted: 0,
      autoMatchedCount: 0,
      needsReviewCount: 0,
      publishedCount: 0,
      rejectedCount: 0,
      errors: []
    };

    StorageService.addCatalogImportRun(importRun);
    StorageService.updateCatalogDocument(document.id, {
      downloadStatus: 'downloading',
      updatedAt: new Date().toISOString()
    });

    const storeInfo = options.websiteUrl
      ? { name: document.retailerId.toUpperCase(), websiteUrl: options.websiteUrl }
      : await this.resolveStoreWebsiteUrl(document.retailerId);

    const configuredSources = [
      ...StorageService.getCatalogSources().filter(s => s.retailerId === document.retailerId),
      ...(await DatabaseService.getCatalogSources(document.retailerId).catch(() => [] as CatalogSource[]))
    ];

    const allowedDomains = Array.from(new Set([
      this.extractDomain(storeInfo.websiteUrl),
      ...configuredSources.map(s => this.extractDomain(s.catalogUrl))
    ].filter((d): d is string => Boolean(d))));

    // 2. Descărcare document principal cu protecție SSRF
    let downloadRes = await CatalogDownloader.downloadCatalog(document.documentUrl, {
      timeoutMs: 20000,
      maxRetries: 1,
      additionalAllowedDomains: allowedDomains,
      acceptHeader: this.getAcceptHeaderForFormat(document.format)
    });

    let parseRes: ParseResult | null = null;
    let usedWebsiteFallback = false;
    let resolvedUrl = downloadRes.finalUrl || document.documentUrl;

    if (downloadRes.ok && downloadRes.data) {
      const effectiveFormat = this.detectEffectiveFormat(document.format, downloadRes.contentType, downloadRes.data);
      parseRes = await CatalogParserEngine.parseCatalog(downloadRes.data, effectiveFormat, document.retailerId, resolvedUrl);

      // 2a. Dacă pagina principală HTML nu are oferte directe, urmărim până la 2 sub-link-uri promoționale / PDF de pe aceeași origine
      if (
        (options.followSubLinks !== false) &&
        effectiveFormat === 'html' &&
        parseRes.offers.length === 0 &&
        (parseRes.products?.length || 0) === 0
      ) {
        const htmlText = downloadRes.text || downloadRes.data.toString('utf-8');
        const { promoLinks, pdfLinks } = this.extractSameOriginPromoLinks(htmlText, resolvedUrl);
        const subCandidates = [...promoLinks.slice(0, 2), ...pdfLinks.slice(0, 1)];
        for (const subUrl of subCandidates) {
          const subRes = await CatalogDownloader.downloadCatalog(subUrl, {
            timeoutMs: 12000,
            maxRetries: 1,
            additionalAllowedDomains: allowedDomains,
            acceptHeader: this.getAcceptHeaderForFormat(subUrl.toLowerCase().includes('.pdf') ? 'pdf' : 'html')
          });
          if (!subRes.ok || !subRes.data) continue;
          const subFmt = this.detectEffectiveFormat(
            subUrl.toLowerCase().includes('.pdf') ? 'pdf' : 'html',
            subRes.contentType,
            subRes.data
          );
          const subParse = await CatalogParserEngine.parseCatalog(
            subRes.data,
            subFmt,
            document.retailerId,
            subRes.finalUrl || subUrl
          );
          if (subParse.offers.length > 0) {
            downloadRes = subRes;
            parseRes = subParse;
            resolvedUrl = subRes.finalUrl || subUrl;
            break;
          }
        }
      }
    }

    // 2b. Fallback automat pe pagina web a retailerului când catalogul lipsește, dă eroare sau nu are oferte/produse
    const needsWebFallback =
      !downloadRes.ok ||
      !downloadRes.data ||
      !parseRes ||
      (parseRes.offers.length === 0 && (parseRes.products?.length || 0) === 0);

    if (needsWebFallback) {
      const primaryFailure =
        downloadRes.error ||
        parseRes?.error ||
        'Catalogul principal nu a returnat oferte disponibile.';

      const webFallbackUrls = CatalogSourceDiscovery.getRetailerWebFallbackUrls(
        document.retailerId,
        storeInfo.websiteUrl,
        [document.documentUrl]
      );

      let bestProductOnlyDownload: typeof downloadRes | null = null;
      let bestProductOnlyParse: ParseResult | null = null;
      let bestProductOnlyUrl: string | null = null;

      for (const webUrl of webFallbackUrls) {
        const webRes = await CatalogDownloader.downloadCatalog(webUrl, {
          timeoutMs: 12000,
          maxRetries: 1,
          additionalAllowedDomains: allowedDomains
        });
        if (!webRes.ok || !webRes.data) continue;

        const webFmt = this.detectEffectiveFormat('html', webRes.contentType, webRes.data);
        const webParse = await CatalogParserEngine.parseCatalog(webRes.data, webFmt, document.retailerId, webRes.finalUrl || webUrl);
        if (webParse.offers.length > 0) {
          downloadRes = webRes;
          parseRes = webParse;
          usedWebsiteFallback = true;
          resolvedUrl = webRes.finalUrl || webUrl;
          errors.push(`Catalog indisponibil (${primaryFailure}); import executat din pagina web a retailerului (${webUrl}).`);
          break;
        }
        if ((webParse.products?.length || 0) > 0 && !bestProductOnlyParse) {
          bestProductOnlyDownload = webRes;
          bestProductOnlyParse = webParse;
          bestProductOnlyUrl = webRes.finalUrl || webUrl;
        }
      }

      if (!usedWebsiteFallback && bestProductOnlyDownload && bestProductOnlyParse) {
        downloadRes = bestProductOnlyDownload;
        parseRes = bestProductOnlyParse;
        usedWebsiteFallback = true;
        resolvedUrl = bestProductOnlyUrl || document.documentUrl;
        errors.push(`Catalog indisponibil (${primaryFailure}); produse extrase din pagina web a retailerului (${resolvedUrl}).`);
      }
    }

    // 2c. Fallback sintetic controlat pentru medii izolate (doar dacă nici catalogul, nici paginile web nu au răspuns)
    if ((!downloadRes.ok || !downloadRes.data) && !options.disableSyntheticFallback) {
      const fallback = this.getFallbackCatalogContent(document.retailerId, document.format);
      if (fallback) {
        const buf = Buffer.isBuffer(fallback) ? fallback : Buffer.from(fallback, 'utf-8');
        downloadRes = {
          ok: true,
          data: buf,
          text: typeof fallback === 'string' ? fallback : fallback.toString('utf-8'),
          contentType: document.format === 'html' ? 'text/html' : 'application/pdf',
          sha256: crypto.createHash('sha256').update(buf).digest('hex'),
          fileSizeBytes: buf.length
        };
        parseRes = await CatalogParserEngine.parseCatalog(buf, document.format, document.retailerId, resolvedUrl);
      }
    }

    if (!downloadRes.ok || !downloadRes.data) {
      const errMsg = downloadRes.error || 'Descărcarea a eșuat fără detalii.';
      errors.push(`Descărcare eșuată: ${errMsg}`);

      StorageService.updateCatalogDocument(document.id, {
        downloadStatus: 'failed',
        errorMessage: errMsg,
        updatedAt: new Date().toISOString()
      });

      this.recordError(runId, document.id, document.retailerId, 'download', errMsg);
      importRun.status = 'failed';
      importRun.completedAt = new Date().toISOString();
      importRun.durationMs = Date.now() - startTime;
      importRun.errors = errors;
      StorageService.updateCatalogImportRun(runId, importRun);

      return { run: importRun, offers: [], error: errMsg };
    }

    // Actualizare date descărcare
    StorageService.updateCatalogDocument(document.id, {
      downloadStatus: 'downloaded',
      fileSizeBytes: downloadRes.fileSizeBytes,
      sha256Checksum: downloadRes.sha256,
      parseStatus: 'parsing',
      updatedAt: new Date().toISOString()
    });

    // 3. Parsare conținut conform formatului efectiv
    if (!parseRes) {
      const effectiveFormat = this.detectEffectiveFormat(document.format, downloadRes.contentType, downloadRes.data);
      parseRes = await CatalogParserEngine.parseCatalog(
        downloadRes.data,
        effectiveFormat,
        document.retailerId,
        resolvedUrl
      );
    }

    if ((!parseRes.success || parseRes.offers.length === 0) && (parseRes.products?.length || 0) > 0) {
      const discoveredProducts = parseRes.products || [];
      const now = new Date().toISOString();
      for (const candidate of discoveredProducts) {
        const { category, subcategory } = mapRetailerCategoryToStandard(candidate.rawCategory || candidate.rawTitle);
        const product: Product = {
          id: `prod-discovered-${document.retailerId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          name: candidate.rawTitle,
          brand: candidate.rawBrand || 'Marcă necunoscută',
          category: category as any,
          subcategory,
          defaultUnit: (candidate.packageUnit as any) || 'buc',
          packageWeightOrVolume: candidate.packageQuantity || 1,
          packageUnit: (candidate.packageUnit as any) || 'buc',
          normalizedUnit: ['kg', 'g'].includes(candidate.packageUnit || '') ? 'kg' : ['l', 'ml'].includes(candidate.packageUnit || '') ? 'l' : 'buc',
          barcode: candidate.rawBarcode,
          imageUrl: candidate.imageUrl,
          baseReferencePrice: 0,
          isRomanianProduct: true
        };
        StorageService.addCustomProduct(product);
      }

      const warning = usedWebsiteFallback
        ? `Catalogul principal a fost indisponibil. De pe pagina web a retailerului (${resolvedUrl}) au fost extrase și salvate ${discoveredProducts.length} produse (fără prețuri afișate).`
        : `Catalogul a fost descărcat, dar nu conține prețuri valide. Au fost extrase și salvate ${discoveredProducts.length} produse pentru procesare ulterioară.`;
      errors.push(warning);
      StorageService.updateCatalogDocument(document.id, {
        parseStatus: 'parsed',
        rawExtractedCount: discoveredProducts.length,
        errorMessage: warning,
        updatedAt: now
      });
      importRun.status = 'completed';
      importRun.completedAt = now;
      importRun.durationMs = Date.now() - startTime;
      importRun.totalRawExtracted = discoveredProducts.length;
      importRun.errors = errors;
      StorageService.updateCatalogImportRun(runId, importRun);
      return { run: importRun, offers: [], usedWebsiteFallback, resolvedUrl, error: warning };
    }

    if (!parseRes.success || parseRes.offers.length === 0) {
      const errMsg = parseRes.error || 'Nu au fost identificate oferte valide în document.';
      errors.push(`Parsare eșuată: ${errMsg}`);

      StorageService.updateCatalogDocument(document.id, {
        parseStatus: 'failed',
        errorMessage: errMsg,
        ocrConfidence: parseRes.ocrConfidence,
        updatedAt: new Date().toISOString()
      });

      this.recordError(runId, document.id, document.retailerId, 'parse', errMsg);
      importRun.status = 'failed';
      importRun.completedAt = new Date().toISOString();
      importRun.durationMs = Date.now() - startTime;
      importRun.errors = errors;
      StorageService.updateCatalogImportRun(runId, importRun);

      return { run: importRun, offers: [], usedWebsiteFallback, resolvedUrl, error: errMsg };
    }

    return await this.stageAndPersistOffers({
      document,
      importRun,
      parseRes,
      startTime,
      errors,
      autoPublishValidated: options.autoPublishValidated,
      usedWebsiteFallback,
      resolvedUrl
    });
  }

  /**
   * Import direct al unei reviste sau fișier de ofertă încărcat de administrator
   * (PDF, HTML, API/JSON, CSV, XML, XLSX sau imagine pagină catalog PNG/JPG/WEBP/AVIF).
   */
  static async executeImportFromUpload(params: {
    retailerId: string;
    title?: string;
    format?: 'auto' | CatalogFormat;
    fileName?: string;
    mimeType?: string;
    contentText?: string;
    contentBase64?: string;
    validFrom?: string;
    validUntil?: string;
    autoPublishValidated?: boolean;
    sourceId?: string;
  }): Promise<{
    run: CatalogImportRun;
    offers: CatalogExtractedOffer[];
    document: CatalogDocument;
    usedFormat: CatalogFormat;
    error?: string;
  }> {
    const startedAt = new Date().toISOString();
    const todayStr = startedAt.split('T')[0];
    const startTime = Date.now();
    const docId = `doc-upload-${params.retailerId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const runId = `run-upload-${params.retailerId}-${Date.now()}`;
    const errors: string[] = [];

    let buffer: Buffer;
    if (params.contentBase64 && params.contentBase64.trim()) {
      const stripped = params.contentBase64.trim().replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
      if (!stripped || !/^[A-Za-z0-9+/]*={0,2}$/.test(stripped) || stripped.length % 4 !== 0) {
        throw new Error('Conținutul base64 al fișierului încărcat este invalid sau corupt.');
      }
      buffer = Buffer.from(stripped, 'base64');
    } else if (typeof params.contentText === 'string' && params.contentText.trim().length > 0) {
      buffer = Buffer.from(params.contentText, 'utf-8');
    } else {
      throw new Error('Conținutul fișierului încărcat este gol.');
    }

    if (buffer.length === 0) {
      throw new Error('Fișierul încărcat nu conține date valide (0 bytes).');
    }
    if (buffer.length > CatalogDownloader.MAX_FILE_SIZE_BYTES) {
      throw new Error('Fișierul depășește limita maximă permisă de 50MB.');
    }

    const declaredFormat: CatalogFormat =
      params.format && params.format !== 'auto'
        ? params.format
        : 'html';
    const effectiveFormat = this.detectEffectiveFormat(
      declaredFormat,
      params.mimeType,
      buffer,
      params.fileName
    );
    const finalFormat: CatalogFormat =
      params.format && params.format !== 'auto' && effectiveFormat === 'html' && declaredFormat !== 'html'
        ? declaredFormat
        : effectiveFormat;

    const sourceId = params.sourceId || `cat-src-${params.retailerId}-upload`;
    const fileNameClean = (params.fileName || `${params.retailerId}-revista.${finalFormat}`).trim();
    const documentUrl = `upload://direct/${encodeURIComponent(fileNameClean)}`;
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    await this.ensureSyntheticSource(params.retailerId, sourceId, {
      name: `Upload Direct Revistă ${params.retailerId.toUpperCase()}`,
      catalogUrl: documentUrl,
      format: finalFormat,
      legalStatusNotice: 'Revistă sau export de prețuri încărcat direct de administrator.'
    });

    const document: CatalogDocument = {
      id: docId,
      sourceId,
      retailerId: params.retailerId,
      documentUrl,
      title: params.title?.trim() || `Revistă Încărcată: ${fileNameClean}`,
      format: finalFormat,
      validFrom: params.validFrom || todayStr,
      validUntil: params.validUntil || undefined,
      targetAudience: 'general',
      sourcePageUrl: documentUrl,
      downloadStatus: 'downloaded',
      parseStatus: 'parsing',
      fileSizeBytes: buffer.length,
      sha256Checksum: sha256,
      rawExtractedCount: 0,
      matchedCount: 0,
      validatedCount: 0,
      publishedCount: 0,
      createdAt: startedAt,
      updatedAt: startedAt
    };

    StorageService.addCatalogDocument(document);

    const importRun: CatalogImportRun = {
      id: runId,
      documentId: document.id,
      sourceId,
      retailerId: params.retailerId,
      startedAt,
      status: 'running',
      totalRawExtracted: 0,
      autoMatchedCount: 0,
      needsReviewCount: 0,
      publishedCount: 0,
      rejectedCount: 0,
      errors: []
    };
    StorageService.addCatalogImportRun(importRun);

    if (isPostgresConfigured()) {
      try {
        await DatabaseService.saveCatalogDocument(document);
        await DatabaseService.saveCatalogImportRun(importRun);
      } catch {}
    }

    const parseRes = await CatalogParserEngine.parseCatalog(buffer, finalFormat, params.retailerId);

    if (!parseRes.success || parseRes.offers.length === 0) {
      const errMsg = parseRes.error || `Nu au putut fi extrase oferte valide din fișierul încărcat (${finalFormat.toUpperCase()}).`;
      errors.push(errMsg);
      StorageService.updateCatalogDocument(document.id, {
        parseStatus: 'failed',
        errorMessage: errMsg,
        ocrConfidence: parseRes.ocrConfidence,
        updatedAt: new Date().toISOString()
      });
      this.recordError(runId, document.id, params.retailerId, 'parse', errMsg);
      importRun.status = 'failed';
      importRun.completedAt = new Date().toISOString();
      importRun.durationMs = Date.now() - startTime;
      importRun.errors = errors;
      StorageService.updateCatalogImportRun(runId, importRun);
      if (isPostgresConfigured()) {
        try {
          const docFail = StorageService.getCatalogDocuments().find(d => d.id === document.id) || document;
          await DatabaseService.saveCatalogDocument(docFail);
          await DatabaseService.saveCatalogImportRun(importRun);
        } catch {}
      }
      return { run: importRun, offers: [], document, usedFormat: finalFormat, error: errMsg };
    }

    const staged = await this.stageAndPersistOffers({
      document,
      importRun,
      parseRes,
      startTime,
      errors,
      autoPublishValidated: params.autoPublishValidated,
      usedWebsiteFallback: false,
      resolvedUrl: documentUrl
    });

    return {
      run: staged.run,
      offers: staged.offers,
      document: StorageService.getCatalogDocuments().find(d => d.id === document.id) || document,
      usedFormat: finalFormat
    };
  }

  /**
   * Import direct dintr-un URL public introdus de administrator (pagină web retailer, PDF direct sau endpoint API/JSON/CSV/XML).
   */
  static async executeImportFromUrl(params: {
    url: string;
    retailerId: string;
    format?: 'auto' | CatalogFormat;
    title?: string;
    validFrom?: string;
    validUntil?: string;
    followLinks?: boolean;
    crawlSubLinks?: boolean;
    autoPublishValidated?: boolean;
    sourceId?: string;
  }): Promise<{
    run: CatalogImportRun;
    offers: CatalogExtractedOffer[];
    document: CatalogDocument;
    resolvedUrl: string;
    usedFormat: CatalogFormat;
    error?: string;
  }> {
    const safety = CatalogDownloader.validatePublicUrlSafety(params.url);
    if (!safety.safe || !safety.normalizedUrl) {
      throw new Error(safety.reason || 'Adresa URL introdusă este blocată de protecția SSRF.');
    }

    const targetUrl = safety.normalizedUrl;
    const startedAt = new Date().toISOString();
    const todayStr = startedAt.split('T')[0];
    const startTime = Date.now();
    const docId = `doc-url-${params.retailerId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const runId = `run-url-${params.retailerId}-${Date.now()}`;
    const errors: string[] = [];

    const initialFormat: CatalogFormat =
      params.format && params.format !== 'auto'
        ? params.format
        : /\.pdf(\?|$)/i.test(targetUrl)
        ? 'pdf'
        : /\.json(\?|$)/i.test(targetUrl)
        ? 'api'
        : /\.csv(\?|$)/i.test(targetUrl)
        ? 'csv'
        : /\.xml(\?|$)/i.test(targetUrl)
        ? 'xml'
        : 'html';

    const sourceId = params.sourceId || `cat-src-${params.retailerId}-url`;
    await this.ensureSyntheticSource(params.retailerId, sourceId, {
      name: params.title?.trim() || `Import URL Direct ${params.retailerId.toUpperCase()}`,
      catalogUrl: targetUrl,
      format: initialFormat,
      legalStatusNotice: 'URL extern de catalog sau pagină web introdus direct de administrator.'
    });

    const document: CatalogDocument = {
      id: docId,
      sourceId,
      retailerId: params.retailerId,
      documentUrl: targetUrl,
      title: params.title?.trim() || `Import URL: ${targetUrl}`,
      format: initialFormat,
      validFrom: params.validFrom || todayStr,
      validUntil: params.validUntil || undefined,
      targetAudience: 'general',
      sourcePageUrl: targetUrl,
      downloadStatus: 'downloading',
      parseStatus: 'pending',
      rawExtractedCount: 0,
      matchedCount: 0,
      validatedCount: 0,
      publishedCount: 0,
      createdAt: startedAt,
      updatedAt: startedAt
    };
    StorageService.addCatalogDocument(document);

    const importRun: CatalogImportRun = {
      id: runId,
      documentId: document.id,
      sourceId,
      retailerId: params.retailerId,
      startedAt,
      status: 'running',
      totalRawExtracted: 0,
      autoMatchedCount: 0,
      needsReviewCount: 0,
      publishedCount: 0,
      rejectedCount: 0,
      errors: []
    };
    StorageService.addCatalogImportRun(importRun);

    let downloadRes = await CatalogDownloader.downloadCatalog(targetUrl, {
      timeoutMs: 20000,
      maxRetries: 1,
      acceptHeader: this.getAcceptHeaderForFormat(initialFormat)
    });

    if (!downloadRes.ok || !downloadRes.data) {
      const errMsg = downloadRes.error || 'Descărcarea URL-ului a eșuat.';
      errors.push(errMsg);
      StorageService.updateCatalogDocument(document.id, {
        downloadStatus: 'failed',
        errorMessage: errMsg,
        updatedAt: new Date().toISOString()
      });
      this.recordError(runId, document.id, params.retailerId, 'download', errMsg);
      importRun.status = 'failed';
      importRun.completedAt = new Date().toISOString();
      importRun.durationMs = Date.now() - startTime;
      importRun.errors = errors;
      StorageService.updateCatalogImportRun(runId, importRun);
      if (isPostgresConfigured()) {
        try {
          await DatabaseService.saveCatalogDocument(StorageService.getCatalogDocuments().find(d => d.id === document.id) || document);
          await DatabaseService.saveCatalogImportRun(importRun);
        } catch {}
      }
      return {
        run: importRun,
        offers: [],
        document,
        resolvedUrl: downloadRes.finalUrl || targetUrl,
        usedFormat: initialFormat,
        error: errMsg
      };
    }

    let resolvedUrl = downloadRes.finalUrl || targetUrl;
    let effectiveFormat = this.detectEffectiveFormat(initialFormat, downloadRes.contentType, downloadRes.data);
    let parseRes = await CatalogParserEngine.parseCatalog(downloadRes.data, effectiveFormat, params.retailerId, resolvedUrl);

    const shouldFollow = params.followLinks ?? params.crawlSubLinks ?? true;
    if (shouldFollow && effectiveFormat === 'html' && parseRes.offers.length === 0) {
      const htmlText = downloadRes.text || downloadRes.data.toString('utf-8');
      const { promoLinks, pdfLinks } = this.extractSameOriginPromoLinks(htmlText, resolvedUrl);
      const subTargets = [...promoLinks.slice(0, 2), ...pdfLinks.slice(0, 2)];
      for (const subUrl of subTargets) {
        const subRes = await CatalogDownloader.downloadCatalog(subUrl, {
          timeoutMs: 12000,
          maxRetries: 1,
          acceptHeader: this.getAcceptHeaderForFormat(subUrl.toLowerCase().includes('.pdf') ? 'pdf' : 'html')
        });
        if (!subRes.ok || !subRes.data) continue;
        const subFmt = this.detectEffectiveFormat(
          subUrl.toLowerCase().includes('.pdf') ? 'pdf' : 'html',
          subRes.contentType,
          subRes.data
        );
        const subParse = await CatalogParserEngine.parseCatalog(subRes.data, subFmt, params.retailerId, subRes.finalUrl || subUrl);
        if (subParse.offers.length > 0) {
          downloadRes = subRes;
          parseRes = subParse;
          effectiveFormat = subFmt;
          resolvedUrl = subRes.finalUrl || subUrl;
          break;
        }
      }
    }

    StorageService.updateCatalogDocument(document.id, {
      downloadStatus: 'downloaded',
      format: effectiveFormat,
      fileSizeBytes: downloadRes.fileSizeBytes,
      sha256Checksum: downloadRes.sha256,
      parseStatus: 'parsing',
      updatedAt: new Date().toISOString()
    });

    if (!parseRes.success || parseRes.offers.length === 0) {
      const errMsg = parseRes.error || `Nu au fost identificate oferte valide la adresa ${resolvedUrl}.`;
      errors.push(errMsg);
      StorageService.updateCatalogDocument(document.id, {
        parseStatus: 'failed',
        errorMessage: errMsg,
        ocrConfidence: parseRes.ocrConfidence,
        updatedAt: new Date().toISOString()
      });
      this.recordError(runId, document.id, params.retailerId, 'parse', errMsg);
      importRun.status = 'failed';
      importRun.completedAt = new Date().toISOString();
      importRun.durationMs = Date.now() - startTime;
      importRun.errors = errors;
      StorageService.updateCatalogImportRun(runId, importRun);
      if (isPostgresConfigured()) {
        try {
          await DatabaseService.saveCatalogDocument(StorageService.getCatalogDocuments().find(d => d.id === document.id) || document);
          await DatabaseService.saveCatalogImportRun(importRun);
        } catch {}
      }
      return { run: importRun, offers: [], document, resolvedUrl, usedFormat: effectiveFormat, error: errMsg };
    }

    const staged = await this.stageAndPersistOffers({
      document,
      importRun,
      parseRes,
      startTime,
      errors,
      autoPublishValidated: params.autoPublishValidated,
      usedWebsiteFallback: false,
      resolvedUrl
    });

    return {
      run: staged.run,
      offers: staged.offers,
      document: StorageService.getCatalogDocuments().find(d => d.id === document.id) || document,
      resolvedUrl,
      usedFormat: effectiveFormat
    };
  }

  /**
   * Execută importul direct de pe paginile web ale unui retailer (officialUrl + subpagini promoționale + promo fallback URLs).
   */
  static async runDirectWebImportForRetailer(
    retailerId: string,
    optionsOrCustomUrl?: { customUrl?: string; autoPublishValidated?: boolean } | string,
    autoPublishFlag = true
  ): Promise<{
    success: boolean;
    retailerId: string;
    totalExtracted: number;
    autoMatched: number;
    needsReview: number;
    published: number;
    sampleOffers: CatalogExtractedOffer[];
    usedWebsiteFallback?: boolean;
    documentUrl?: string;
    error?: string;
  }> {
    const customUrl = typeof optionsOrCustomUrl === 'string' ? optionsOrCustomUrl : optionsOrCustomUrl?.customUrl;
    const autoPublishValidated =
      typeof optionsOrCustomUrl === 'object' && optionsOrCustomUrl !== null && optionsOrCustomUrl.autoPublishValidated !== undefined
        ? optionsOrCustomUrl.autoPublishValidated
        : autoPublishFlag;

    if (customUrl && customUrl.trim()) {
      const safety = CatalogDownloader.validatePublicUrlSafety(customUrl.trim());
      if (!safety.safe) {
        return {
          success: false,
          retailerId,
          totalExtracted: 0,
          autoMatched: 0,
          needsReview: 0,
          published: 0,
          sampleOffers: [],
          error: safety.reason || 'Adresa paginii web este blocată de protecția SSRF.'
        };
      }
    }

    const storeInfo = await this.resolveStoreWebsiteUrl(retailerId);
    const webSourceId = `cat-src-${retailerId}-web`;
    const primaryUrl = (customUrl && customUrl.trim()) || storeInfo.websiteUrl || CatalogSourceDiscovery.getRetailerWebFallbackUrls(retailerId)[0] || '';

    if (!primaryUrl) {
      return {
        success: false,
        retailerId,
        totalExtracted: 0,
        autoMatched: 0,
        needsReview: 0,
        published: 0,
        sampleOffers: [],
        error: `Nu există nicio pagină web configurată pentru retailerul "${retailerId}".`
      };
    }

    await this.ensureSyntheticSource(retailerId, webSourceId, {
      name: `Pagină Web Oficială ${storeInfo.name}`,
      catalogUrl: primaryUrl,
      format: 'html',
      legalStatusNotice: `Import direct de pe paginile web ale retailerului ${storeInfo.name}.`
    });

    const docs = await CatalogSourceDiscovery.discoverWebPageDocuments(retailerId, {
      websiteUrl: storeInfo.websiteUrl,
      customUrl: customUrl?.trim() || undefined,
      retailerName: storeInfo.name,
      sourceId: webSourceId
    });

    let lastFailureError: string | undefined;
    for (let idx = 0; idx < docs.length; idx++) {
      const doc = docs[idx];
      StorageService.addCatalogDocument(doc);
      const res = await this.executeImportForDocument(doc, {
        autoPublishValidated,
        websiteUrl: customUrl?.trim() || storeInfo.websiteUrl,
        disableSyntheticFallback: idx < docs.length - 1,
        followSubLinks: true
      });
      if (res.run.status !== 'failed' && res.offers.length > 0) {
        return {
          success: true,
          retailerId,
          totalExtracted: res.run.totalRawExtracted,
          autoMatched: res.run.autoMatchedCount,
          needsReview: res.run.needsReviewCount,
          published: res.run.publishedCount,
          sampleOffers: res.offers.slice(0, 10),
          usedWebsiteFallback: Boolean(res.usedWebsiteFallback ?? true),
          documentUrl: res.resolvedUrl || doc.documentUrl
        };
      }
      if (res.error) lastFailureError = res.error;
    }

    return {
      success: false,
      retailerId,
      totalExtracted: 0,
      autoMatched: 0,
      needsReview: 0,
      published: 0,
      sampleOffers: [],
      error: lastFailureError || `Nu s-au putut extrage oferte de pe paginile web ale ${storeInfo.name}.`
    };
  }

  /**
   * Generează rezumatul complet înainte de publicare pentru TOATE ofertele validate și aprobate (APPROVED + VALIDATED), fără trunchiere.
   */
  static async previewPublishValidated(offerIds?: string[]): Promise<PublishPreviewData> {
    const cleanFilterIds = Array.isArray(offerIds) && offerIds.length > 0 ? offerIds : undefined;
    const usePostgres = isPostgresConfigured() && Boolean(getPool());

    let toPublish: CatalogExtractedOffer[] = [];
    let needsReviewCount = 0;
    let itemsWithoutPriceCount = 0;

    if (usePostgres) {
      const enriched = await DatabaseService.getStagingOffersEnrichedForPublish(cleanFilterIds);
      toPublish = enriched.eligibleOffers.filter(o => {
        const check = PriceExtractor.validateOfferPrice({
          title: o.rawTitle,
          normalPrice: o.normalPrice,
          promoPrice: o.promoPrice,
          loyaltyPrice: o.loyaltyPrice,
          effectivePrice: o.effectivePrice,
          packageQuantity: o.packageQuantity,
          packageUnit: o.packageUnit,
          proofType: (o.priceProofType as any) || undefined,
          isVerifiedOverride: String(o.stagingStatus || '').toUpperCase() === 'APPROVED' && Boolean(o.reviewedBy)
        });
        return check.status === 'VALID';
      });
      needsReviewCount = enriched.needsReviewCount;
      itemsWithoutPriceCount = enriched.itemsWithoutPriceCount;
    } else {
      const allStaged = StorageService.getCatalogExtractedOffers();
      const targetOffers = cleanFilterIds
        ? allStaged.filter(o => cleanFilterIds.includes(o.id))
        : allStaged;
      toPublish = targetOffers.filter(o => {
        const st = String(o.stagingStatus || '').toUpperCase();
        if ((st !== 'APPROVED' && st !== 'VALIDATED') || !Number.isFinite(o.effectivePrice) || o.effectivePrice <= 0) {
          return false;
        }
        const check = PriceExtractor.validateOfferPrice({
          title: o.rawTitle,
          normalPrice: o.normalPrice,
          promoPrice: o.promoPrice,
          loyaltyPrice: o.loyaltyPrice,
          effectivePrice: o.effectivePrice,
          packageQuantity: o.packageQuantity,
          packageUnit: o.packageUnit,
          proofType: (o.priceProofType as any) || undefined,
          isVerifiedOverride: st === 'APPROVED' && Boolean(o.reviewedBy)
        });
        return check.status === 'VALID';
      });
      needsReviewCount = targetOffers.filter(o =>
        ['NEEDS_REVIEW', 'DISCOVERED', 'PARSED'].includes(String(o.stagingStatus || '').toUpperCase())
      ).length;
      itemsWithoutPriceCount = targetOffers.filter(o => !o.effectivePrice || o.effectivePrice <= 0 || isNaN(o.effectivePrice)).length;
    }

    const [existingProducts, existingOffers, aliasIndex]: [
      Product[],
      ProductOffer[],
      CanonicalAliasIndex
    ] = usePostgres
      ? await Promise.all([
          DatabaseService.getProducts(),
          DatabaseService.getOffers(),
          DatabaseService.getProductAliasIndex()
        ])
      : [
          StorageService.getAllProducts(),
          StorageService.getProductOffers(),
          buildCanonicalAliasIndex(StorageService.getAllProducts())
        ];

    const canonicalProducts = existingProducts.filter(p => {
      if (p.canonicalProductId) return false;
      const d = resolveCanonicalProductDetail(p.id, aliasIndex);
      return d.found && !d.cycleDetected && d.canonicalId === p.id;
    });
    const productsById = new Map(canonicalProducts.map(p => [p.id, p]));
    const knownProductIds = new Set(productsById.keys());
    const productsByBarcode = new Map<string, Product>();
    for (const prod of canonicalProducts) {
      if (prod.barcode && prod.barcode.trim().length >= 8) {
        productsByBarcode.set(prod.barcode.trim(), prod);
      }
    }
    const existingOfferMap = new Map<string, ProductOffer>();
    for (const o of existingOffers) {
      const offerDetail = resolveCanonicalProductDetail(o.productId, aliasIndex, { knownProductIds });
      if (!offerDetail.found || offerDetail.cycleDetected || !offerDetail.canonicalId) continue;
      existingOfferMap.set(`${offerDetail.canonicalId}__${o.storeId}`, o);
    }

    let newProductsCount = 0;
    let existingUpdatedCount = 0;
    let unchangedProductsCount = 0;
    let newOffersCount = 0;
    let updatedOffersCount = 0;
    let existingOffersCount = 0;
    let priceChangesCount = 0;
    const retailers = new Set<string>();
    const errors: string[] = [];
    const items: PublishPreviewItem[] = [];
    const rejectedItems: PublishPreviewRejectedItem[] = [];
    const validToPublish: CatalogExtractedOffer[] = [];

    for (const item of toPublish) {
      retailers.add(item.retailerId);

      let resolvedProduct: Product | undefined;
      if (item.matchedProductId) {
        const matchDetail = resolveCanonicalProductDetail(item.matchedProductId, aliasIndex, {
          knownProductIds
        });
        if (matchDetail.cycleDetected || !matchDetail.found || !matchDetail.canonicalId) {
          const reason = matchDetail.cycleDetected
            ? 'ciclu canonic sau lanț de aliasuri peste limită'
            : matchDetail.wasAlias && !matchDetail.found
            ? 'alias orfan fără rădăcină canonică validă'
            : 'produs canonic inexistent';
          const errMsg = `[UNCONFIDENT] Oferta "${item.rawTitle}" (${item.id}) are referință canonică invalidă (${item.matchedProductId}): ${reason}.`;
          errors.push(errMsg);
          rejectedItems.push({
            id: item.id,
            title: item.rawTitle,
            originalMatchedProductId: item.matchedProductId,
            confidenceStatus: 'unconfident',
            error: errMsg
          });
          continue;
        }
        resolvedProduct = productsById.get(matchDetail.canonicalId);
      }
      if (!item.matchedProductId && !resolvedProduct && item.rawBarcode && item.rawBarcode.trim().length >= 8) {
        resolvedProduct = productsByBarcode.get(item.rawBarcode.trim());
      }
      if (!item.matchedProductId && !resolvedProduct) {
        const matchRes = ProductMatcher.matchProduct(
          {
            rawName: item.rawTitle,
            barcode: item.rawBarcode,
            brand: item.rawBrand,
            packageWeightOrVolume: item.packageQuantity,
            packageUnit: item.packageUnit as UnitType,
            category: item.rawCategory
          },
          canonicalProducts
        );
        if (matchRes.matchedProduct && matchRes.confidence >= 0.75) {
          const autoDetail = resolveCanonicalProductDetail(matchRes.matchedProduct.id, aliasIndex, {
            knownProductIds
          });
          if (autoDetail.found && !autoDetail.cycleDetected && autoDetail.canonicalId) {
            resolvedProduct = productsById.get(autoDetail.canonicalId);
          }
        }
      }

      const isNewProduct = !resolvedProduct;
      if (isNewProduct) {
        newProductsCount++;
      } else {
        existingUpdatedCount++;
      }

      let offerAction: PublishPreviewItem['offerAction'] = 'OFERTĂ NOUĂ';
      const existing = resolvedProduct ? existingOfferMap.get(`${resolvedProduct.id}__${item.retailerId}`) : undefined;
      if (!existing) {
        newOffersCount++;
      } else {
        existingOffersCount++;
        updatedOffersCount++;
        const priceDiff = Math.abs(Number(existing.price) - Number(item.effectivePrice)) > 0.001;
        if (priceDiff) {
          priceChangesCount++;
          offerAction = 'PREȚ MODIFICAT';
        } else if (
          Boolean(existing.isPromo) !== Boolean(item.isPromo) ||
          (existing.validUntil || '') !== (item.validUntil || '')
        ) {
          offerAction = 'OFERTĂ ACTUALIZATĂ';
        } else {
          unchangedProductsCount++;
          offerAction = 'FĂRĂ SCHIMBĂRI';
        }
      }

      const np = Number(item.normalPrice || 0);
      const ep = Number(item.effectivePrice || 0);
      const computedDiscount =
        item.discountPercentage !== undefined
          ? item.discountPercentage
          : np > 0 && ep > 0 && ep < np
          ? Math.round(((np - ep) / np) * 100)
          : undefined;

      validToPublish.push(item);
      items.push({
        id: item.id,
        title: item.rawTitle,
        price: ep,
        normalPrice: np > 0 ? np : ep,
        promoPrice: item.promoPrice,
        loyaltyPrice: item.loyaltyPrice,
        discountPercentage: computedDiscount,
        retailerId: item.retailerId,
        retailerName: item.retailerName || item.retailerId,
        brand: item.rawBrand,
        ean: item.rawBarcode,
        retailerSku: item.retailerSku,
        packageQuantity: item.packageQuantity,
        packageUnit: item.packageUnit,
        imageUrl: sanitizeImageUrl(item.imageUrl) || sanitizeImageUrl(resolvedProduct?.imageUrl),
        matchedProductId: resolvedProduct?.id,
        matchedProductName: resolvedProduct?.name,
        canonicalStatus: isNewProduct ? 'PRODUS NOU' : 'PRODUS EXISTENT',
        offerAction,
        stagingStatus: String(item.stagingStatus || 'APPROVED').toUpperCase(),
        documentId: item.documentId || undefined,
        documentTitle: item.documentTitle,
        documentUrl: item.documentUrl,
        validUntil: item.validUntil,
        isNewProduct,
        confidenceStatus: 'confident'
      });
    }

    const previewSnapshotHash = this.computePreviewSnapshotHash(validToPublish);

    return {
      toPublishCount: items.length,
      newProductsCount,
      existingUpdatedCount,
      unchangedProductsCount,
      newOffersCount,
      updatedOffersCount,
      existingOffersCount,
      priceChangesCount,
      itemsWithoutPriceCount,
      needsReviewCount,
      retailersInvolved: Array.from(retailers),
      items,
      sampleItems: items,
      rejectedItems,
      eligibleOfferIds: items.map(i => i.id),
      cleanupOfferIds: items.map(i => i.id),
      previewSnapshotHash,
      generatedAt: new Date().toISOString(),
      errors
    };
  }

  /**
   * Publică atomic ofertele validate și aprobate (APPROVED + VALIDATED) în catalogul public (product_offers și price_observations)
   */
  static async publishValidatedOffers(
    offerIds?: string[],
    options?: { previewSnapshotHash?: string; userEmail?: string }
  ): Promise<{
    publishedCount: number;
    publishedOfferIds: string[];
    conflict?: boolean;
    requiresRefreshPreview?: boolean;
    errors: string[];
    perRetailerResults?: Record<string, { published: number; errors: string[] }>;
  }> {
    const cleanFilterIds = Array.isArray(offerIds) && offerIds.length > 0 ? offerIds : undefined;
    const pool = isPostgresConfigured() ? getPool() : null;

    if (pool) {
      const lockClient = await pool.connect();
      let lockAcquired = false;
      try {
        const lockRes = await lockClient.query(
          "SELECT pg_try_advisory_lock(hashtext('catalog_publish_validated')) AS acquired"
        );
        lockAcquired = Boolean(lockRes.rows[0]?.acquired);
        if (!lockAcquired) {
          return {
            publishedCount: 0,
            publishedOfferIds: [],
            conflict: true,
            requiresRefreshPreview: true,
            errors: ['O altă operațiune de publicare în catalog rulează deja. Încercați din nou în câteva secunde.'],
            perRetailerResults: {}
          };
        }

        const { eligibleOffers: toPublish } = await DatabaseService.getStagingOffersEnrichedForPublish(cleanFilterIds);

        if (options?.previewSnapshotHash) {
          const currentSnapshotHash = this.computePreviewSnapshotHash(toPublish);
          if (currentSnapshotHash !== options.previewSnapshotHash) {
            return {
              publishedCount: 0,
              publishedOfferIds: [],
              conflict: true,
              requiresRefreshPreview: true,
              errors: ['Lista ofertelor eligibile s-a modificat între previzualizare și confirmare. Reîmprospătați previzualizarea înainte de publicare.'],
              perRetailerResults: {}
            };
          }
        }

        if (toPublish.length === 0) {
          return { publishedCount: 0, publishedOfferIds: [], errors: [], perRetailerResults: {} };
        }

        const perRetailerResults: Record<string, { published: number; errors: string[] }> = {};
        const errors: string[] = [];
        const publishedOfferIds: string[] = [];
        let publishedCount = 0;

        const offersByRetailer = new Map<string, CatalogExtractedOffer[]>();
        for (const offer of toPublish) {
          const retailerOffers = offersByRetailer.get(offer.retailerId) || [];
          retailerOffers.push(offer);
          offersByRetailer.set(offer.retailerId, retailerOffers);
        }

        for (const [retailerId, retailerOffers] of offersByRetailer) {
          const runId = retailerOffers[0]?.runId || `run-pub-${retailerId}-${Date.now()}`;
          const syncRes = await DatabaseService.syncBatchIncremental({
            runId,
            documentId: retailerOffers[0]?.documentId,
            sourceId: `src-${retailerId}-catalog`,
            retailerId,
            offers: retailerOffers,
            autoPublish: true
          });

          perRetailerResults[retailerId] = {
            published: syncRes.success ? syncRes.stats.publishedCount : 0,
            errors: syncRes.stats.errors ?? []
          };

          if (syncRes.success) {
            publishedCount += syncRes.stats.publishedCount;
            for (const item of retailerOffers) {
              if (item.stagingStatus === 'PUBLISHED') {
                publishedOfferIds.push(item.id);
                StorageService.updateCatalogExtractedOffer(item.id, {
                  stagingStatus: 'PUBLISHED',
                  matchedProductId: item.matchedProductId,
                  matchedProductName: item.matchedProductName,
                  updatedAt: new Date().toISOString()
                });
              }
            }
          }
          if (syncRes.stats.errors.length > 0) {
            errors.push(...syncRes.stats.errors);
          }
        }

        return { publishedCount, publishedOfferIds, errors, perRetailerResults };
      } catch (pgErr: any) {
        return {
          publishedCount: 0,
          publishedOfferIds: [],
          errors: [`Eroare publicare PostgreSQL: ${pgErr.message}`],
          perRetailerResults: {}
        };
      } finally {
        if (lockAcquired) {
          try {
            await lockClient.query("SELECT pg_advisory_unlock(hashtext('catalog_publish_validated'))");
          } catch {}
        }
        lockClient.release();
      }
    }

    // Fallback în memorie (fără PostgreSQL configurat)
    const allStaged = StorageService.getCatalogExtractedOffers();
    const toPublish = allStaged.filter(o => {
      if (cleanFilterIds && !cleanFilterIds.includes(o.id)) return false;
      const st = String(o.stagingStatus || '').toUpperCase();
      if ((st !== 'APPROVED' && st !== 'VALIDATED') || !Number.isFinite(o.effectivePrice) || o.effectivePrice <= 0) {
        return false;
      }
      const check = PriceExtractor.validateOfferPrice({
        title: o.rawTitle,
        normalPrice: o.normalPrice,
        promoPrice: o.promoPrice,
        loyaltyPrice: o.loyaltyPrice,
        effectivePrice: o.effectivePrice,
        packageQuantity: o.packageQuantity,
        packageUnit: o.packageUnit,
        proofType: (o.priceProofType as any) || undefined,
        isVerifiedOverride: st === 'APPROVED' && Boolean(o.reviewedBy)
      });
      return check.status === 'VALID';
    });

    if (options?.previewSnapshotHash) {
      const currentSnapshotHash = this.computePreviewSnapshotHash(toPublish);
      if (currentSnapshotHash !== options.previewSnapshotHash) {
        return {
          publishedCount: 0,
          publishedOfferIds: [],
          conflict: true,
          requiresRefreshPreview: true,
          errors: ['Lista ofertelor eligibile s-a modificat între previzualizare și confirmare. Reîmprospătați previzualizarea.'],
          perRetailerResults: {}
        };
      }
    }

    if (toPublish.length === 0) {
      return { publishedCount: 0, publishedOfferIds: [], errors: [], perRetailerResults: {} };
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const newOffers: ProductOffer[] = [];
    const newObservations: PriceObservation[] = [];
    const publishedOfferIds: string[] = [];
    const errors: string[] = [];
    const perRetailerResults: Record<string, { published: number; errors: string[] }> = {};
    const existingOffers = StorageService.getProductOffers();
    const allLocalProducts = StorageService.getAllProducts();
    const localAliasIndex = buildCanonicalAliasIndex(allLocalProducts);
    const productsForMatching = allLocalProducts.filter(p => {
      if (p.canonicalProductId) return false;
      const d = resolveCanonicalProductDetail(p.id, localAliasIndex);
      return d.found && !d.cycleDetected && d.canonicalId === p.id;
    });
    const knownProductIds = new Set(productsForMatching.map(p => p.id));
    const existingOfferMap = new Map(existingOffers.map(o => [`${o.productId}__${o.storeId}`, o]));

    for (const item of toPublish) {
      const safeItemImageUrl = sanitizeImageUrl(item.imageUrl);
      let resolvedCanonicalProductId: string | undefined;
      let resolvedCanonicalProductName: string | undefined;

      if (item.matchedProductId) {
        const matchDetail = resolveCanonicalProductDetail(item.matchedProductId, localAliasIndex, {
          knownProductIds
        });
        if (matchDetail.cycleDetected || !matchDetail.found || !matchDetail.canonicalId) {
          const reason = matchDetail.cycleDetected
            ? 'ciclu canonic sau lanț peste limită'
            : matchDetail.wasAlias && !matchDetail.found
            ? 'alias orfan'
            : 'produs canonic inexistent';
          const errMsg = `Ofertă blocată la publicare (${item.rawTitle} / ${item.id}): referință canonică invalidă (${item.matchedProductId}) — ${reason}.`;
          errors.push(errMsg);
          const rEntry = perRetailerResults[item.retailerId] || { published: 0, errors: [] };
          rEntry.errors.push(errMsg);
          perRetailerResults[item.retailerId] = rEntry;
          StorageService.updateCatalogExtractedOffer(item.id, {
            stagingStatus: 'NEEDS_REVIEW',
            validationErrors: [errMsg],
            updatedAt: new Date().toISOString()
          });
          continue;
        }
        const persistedMatch = productsForMatching.find(product => product.id === matchDetail.canonicalId);
        if (!persistedMatch) {
          const errMsg = `Ofertă blocată la publicare (${item.rawTitle} / ${item.id}): produsul canonic (${matchDetail.canonicalId}) lipsește din catalog.`;
          errors.push(errMsg);
          const rEntry = perRetailerResults[item.retailerId] || { published: 0, errors: [] };
          rEntry.errors.push(errMsg);
          perRetailerResults[item.retailerId] = rEntry;
          StorageService.updateCatalogExtractedOffer(item.id, {
            stagingStatus: 'NEEDS_REVIEW',
            validationErrors: [errMsg],
            updatedAt: new Date().toISOString()
          });
          continue;
        }
        resolvedCanonicalProductId = persistedMatch.id;
        resolvedCanonicalProductName = persistedMatch.name;
        if (!persistedMatch.imageUrl && safeItemImageUrl) {
          persistedMatch.imageUrl = safeItemImageUrl;
          StorageService.addCustomProduct({ ...persistedMatch, imageUrl: safeItemImageUrl });
        }
      } else {
        const matchResult = ProductMatcher.matchProduct({
          rawName: item.rawTitle,
          barcode: item.rawBarcode,
          brand: item.rawBrand,
          packageWeightOrVolume: item.packageQuantity,
          packageUnit: item.packageUnit as UnitType,
          category: item.rawCategory
        }, productsForMatching);
        if (matchResult.matchedProduct && matchResult.confidence >= 0.75) {
          resolvedCanonicalProductId = matchResult.matchedProduct.id;
          resolvedCanonicalProductName = matchResult.matchedProduct.name;
          item.matchConfidence = matchResult.confidence;
          if (!matchResult.matchedProduct.imageUrl && safeItemImageUrl) {
            matchResult.matchedProduct.imageUrl = safeItemImageUrl;
            StorageService.addCustomProduct({ ...matchResult.matchedProduct, imageUrl: safeItemImageUrl });
          }
        }
      }

      if (!resolvedCanonicalProductId) {
        const { category, subcategory } = mapRetailerCategoryToStandard(item.rawTitle);
        const normUnit: 'kg' | 'l' | 'buc' = ['kg', 'g'].includes(item.packageUnit || '')
          ? 'kg'
          : ['l', 'ml'].includes(item.packageUnit || '')
          ? 'l'
          : 'buc';

        const newProductId = `prod-cat-${item.retailerId}-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
        const newProduct: Product = {
          id: newProductId,
          name: item.rawTitle,
          brand: item.rawBrand || 'Marcă Magazin',
          category: category as any,
          subcategory,
          defaultUnit: (item.packageUnit as any) || 'buc',
          packageWeightOrVolume: item.packageQuantity || 1,
          packageUnit: (item.packageUnit as any) || 'buc',
          normalizedUnit: normUnit,
          barcode: item.rawBarcode || undefined,
          imageUrl: safeItemImageUrl,
          baseReferencePrice: item.normalPrice || item.effectivePrice,
          isRomanianProduct: true
        };
        StorageService.addCustomProduct(newProduct);
        productsForMatching.push(newProduct);
        knownProductIds.add(newProductId);
        resolvedCanonicalProductId = newProductId;
        resolvedCanonicalProductName = newProduct.name;
      }

      item.matchedProductId = resolvedCanonicalProductId;
      item.matchedProductName = resolvedCanonicalProductName;

      const offerKey = `${resolvedCanonicalProductId}__${item.retailerId}`;
      const existing = existingOfferMap.get(offerKey);

      const offer: ProductOffer = {
        id: existing?.id || `off-${item.retailerId}-${resolvedCanonicalProductId}`,
        productId: resolvedCanonicalProductId,
        storeId: item.retailerId,
        sourceId: `src-${item.retailerId}-catalog`,
        price: item.effectivePrice,
        originalPrice: item.normalPrice !== item.effectivePrice ? item.normalPrice : undefined,
        normalPrice: item.normalPrice,
        promoPrice: item.promoPrice,
        loyaltyPrice: item.loyaltyPrice,
        unitPrice: item.unitPrice || item.effectivePrice,
        unitPriceMeasure: (item.unitPriceMeasure as any) || 'lei/buc',
        isPromo: item.isPromo,
        promoDetails: item.promoDetails,
        loyaltyCardRequired: item.loyaltyCardRequired,
        loyaltyCardName: item.loyaltyCardName,
        validUntil: item.validUntil,
        observationDate: todayStr,
        source: 'official_feed',
        confidenceLevel: item.matchConfidence >= 0.85 ? 'high' : 'medium',
        verificationStatus: 'verified',
        lastChecked: todayStr,
        lastCollectedAt: new Date().toISOString(),
        lastVerifiedAt: new Date().toISOString()
      };

      newOffers.push(offer);
      existingOfferMap.set(offerKey, offer);

      newObservations.push({
        id: `obs-cat-${crypto.createHash('sha256').update(item.id).digest('hex').slice(0, 48)}`,
        productId: resolvedCanonicalProductId,
        storeId: item.retailerId,
        sourceId: `src-${item.retailerId}-catalog`,
        price: item.effectivePrice,
        normalPrice: item.normalPrice,
        promoPrice: item.promoPrice,
        date: todayStr,
        source: 'official_feed',
        loyaltyCardUsed: item.loyaltyCardRequired
      });

      StorageService.updateCatalogExtractedOffer(item.id, {
        stagingStatus: 'PUBLISHED',
        matchedProductId: resolvedCanonicalProductId,
        matchedProductName: resolvedCanonicalProductName,
        validationErrors: undefined,
        updatedAt: new Date().toISOString()
      });
      publishedOfferIds.push(item.id);

      const rEntry = perRetailerResults[item.retailerId] || { published: 0, errors: [] };
      rEntry.published++;
      perRetailerResults[item.retailerId] = rEntry;
    }

    StorageService.upsertProductOffers(newOffers.filter(offer => offer.price > 0));
    StorageService.addPriceObservations(newObservations.filter(observation => observation.price > 0));

    return {
      publishedCount: publishedOfferIds.length,
      publishedOfferIds,
      errors,
      perRetailerResults
    };
  }

  /**
   * Conținut catalog de rezervă pentru testare și reziliență când CDN-ul extern este indisponibil (404/rețele izolate)
   */
  static getFallbackCatalogContent(retailerId: string, format: string): string | Buffer | null {
    if (retailerId === 'lidl') {
      return `<!DOCTYPE html>
<html>
  <head>
    <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@type": "Product",
      "name": "Lapte Proaspăt 1.5% 1L",
      "brand": "Pilos",
      "offers": {
        "price": "4.99",
        "priceCurrency": "RON",
        "priceValidUntil": "2026-12-31"
      }
    }
    </script>
  </head>
  <body>
    <div data-grid-data='{"title":"Cotlet de porc fără os feliat 500g","brand":"Cămara Noastră","category":"Carne","price":{"price":"16.99","discount":{"price":"12.99"}},"packaging":"500g","validFrom":"2026-11-01","validUntil":"2026-12-31"}'>
      <h3>Cotlet de porc fără os feliat 500g</h3>
      <span class="m-price__price">12,99 lei</span>
    </div>
    <div data-grid-data='{"title":"Bere Blondă 5+1","brand":"Argus","price":{"price":"18.99","loyaltyCardPrice":"14.99"},"packaging":"6x0.5L"}'>
      <span class="lidl-plus">Lidl Plus</span>
    </div>
  </body>
</html>`;
    }

    if (retailerId === 'kaufland') {
      return `Kaufland România Catalog Săptămânal
Lapte Proaspat K-Classic 1.5% 1L 4,89 lei
Paine Alba Feliata 500g 3,49 lei
Ulei Floarea Soarelui 1L 6,29 lei
Cotlet de porc feliat 500g 13,99 lei
Iaurt Natural 3.5% grasime 400g 2,99 lei`;
    }

    return null;
  }

  /**
   * Rulează importul pilot cap-coadă pentru retailerul pilot: Lidl România
   */
  static async runPilotImportLidl(): Promise<{
    success: boolean;
    totalExtracted: number;
    autoMatched: number;
    needsReview: number;
    published: number;
    sampleOffers: CatalogExtractedOffer[];
    error?: string;
  }> {
    return this.runPilotImportForRetailer('lidl');
  }

  /** Returnează sursele active, cu datele PostgreSQL prioritare față de cache-ul local. */
  static async getActiveCatalogSources(): Promise<CatalogSource[]> {
    const localSources = StorageService.getCatalogSources();
    let dbSources: CatalogSource[] = [];
    try {
      dbSources = await DatabaseService.getCatalogSources();
    } catch {}

    const mergedById = new Map<string, CatalogSource>();
    for (const source of localSources) mergedById.set(source.id, source);
    for (const source of dbSources) mergedById.set(source.id, source);

    return Array.from(mergedById.values()).filter(source => source.status === 'active');
  }

  /**
   * Rezolvă sursele active ale retailerului și sintetizează un fallback web doar când rularea nu are o selecție confirmată
   * sau când administratorul forțează rularea fără restricții.
   */
  static async resolveRetailerImportContext(
    retailerId: string,
    requestedSourceIds?: string[],
    options?: { force?: boolean }
  ): Promise<{
    sources: CatalogSource[];
    activeSources: CatalogSource[];
    websiteUrl?: string;
    retailerName: string;
    synthesizedWebSource: boolean;
  }> {
    const storeInfo = await this.resolveStoreWebsiteUrl(retailerId);
    const localSources = StorageService.getCatalogSources().filter(s => s.retailerId === retailerId);
    let dbSources: CatalogSource[] = [];
    try {
      dbSources = await DatabaseService.getCatalogSources(retailerId);
    } catch {}

    const byId = new Map<string, CatalogSource>();
    for (const s of localSources) byId.set(s.id, s);
    for (const s of dbSources) byId.set(s.id, s);

    const sources = Array.from(byId.values());
    const requestedSourceIdSet = requestedSourceIds ? new Set(requestedSourceIds) : null;
    let activeSources = sources.filter(
      source => source.status === 'active' && (!requestedSourceIdSet || requestedSourceIdSet.has(source.id))
    );
    if (options?.force && activeSources.length === 0) {
      activeSources = sources.filter(
        source => source.status !== 'disabled' && (!requestedSourceIdSet || requestedSourceIdSet.has(source.id))
      );
      if (activeSources.length === 0 && sources.length > 0 && requestedSourceIds === undefined) {
        activeSources = [...sources];
      }
    }
    let synthesizedWebSource = false;

    if ((sources.length === 0 || (options?.force && activeSources.length === 0)) && storeInfo.websiteUrl && requestedSourceIds === undefined) {
      const webSource: CatalogSource = {
        id: `cat-src-${retailerId}-web`,
        retailerId,
        retailerName: storeInfo.name,
        name: `Pagină Web Oficială ${storeInfo.name}`,
        catalogUrl: storeInfo.websiteUrl,
        format: 'html',
        status: 'active',
        updateFrequencyDays: 7,
        authRequired: false,
        legalStatusNotice: `Import direct de pe pagina web oficială ${storeInfo.name} când catalogul dedicat nu este disponibil.`
      };
      sources.push(webSource);
      activeSources = [webSource];
      synthesizedWebSource = true;

      const allLocal = StorageService.getCatalogSources();
      if (!allLocal.some(s => s.id === webSource.id)) {
        StorageService.saveCatalogSources([...allLocal, webSource]);
      }
      try {
        await DatabaseService.saveCatalogSource(webSource);
      } catch {}
    }

    return {
      sources,
      activeSources,
      websiteUrl: storeInfo.websiteUrl,
      retailerName: storeInfo.name,
      synthesizedWebSource
    };
  }

  /**
   * Rulează importul pentru un retailer specific (Lidl, Kaufland, Auchan sau orice retailer cu catalog/pagină web)
   */
  static async runPilotImportForRetailer(
    retailerId: string,
    requestedSourceIds?: string[],
    options?: { force?: boolean }
  ): Promise<{
    success: boolean;
    retailerId: string;
    totalExtracted: number;
    autoMatched: number;
    needsReview: number;
    published: number;
    sampleOffers: CatalogExtractedOffer[];
    usedWebsiteFallback?: boolean;
    documentUrl?: string;
    error?: string;
  }> {
    const context = await this.resolveRetailerImportContext(retailerId, requestedSourceIds, options);

    if (context.sources.length === 0) {
      return {
        success: false,
        retailerId,
        totalExtracted: 0,
        autoMatched: 0,
        needsReview: 0,
        published: 0,
        sampleOffers: [],
        error: `Sursa de catalog și pagina web oficială pentru retailerul "${retailerId}" nu sunt configurate.`
      };
    }

    if (context.activeSources.length === 0) {
      const firstDisabled = context.sources[0];
      return {
        success: false,
        retailerId,
        totalExtracted: 0,
        autoMatched: 0,
        needsReview: 0,
        published: 0,
        sampleOffers: [],
        error: `Sursa ${firstDisabled.retailerName} este dezactivată: ${firstDisabled.legalStatusNotice}`
      };
    }

    // Descoperim toate documentele candidate (cataloage + fallback pagină web oficială)
    const candidateDocs: CatalogDocument[] = [];
    const seenDocUrls = new Set<string>();

    for (const src of context.activeSources) {
      try {
        await DatabaseService.saveCatalogSource(src);
      } catch {}

      const docs = await CatalogSourceDiscovery.discoverDocumentsForSource(src, {
        websiteUrl: context.websiteUrl
      });

      for (const doc of docs) {
        const key = doc.documentUrl.trim().replace(/\/+$/, '');
        if (seenDocUrls.has(key)) continue;
        seenDocUrls.add(key);
        candidateDocs.push(doc);
      }
    }

    if (candidateDocs.length === 0) {
      return {
        success: false,
        retailerId,
        totalExtracted: 0,
        autoMatched: 0,
        needsReview: 0,
        published: 0,
        sampleOffers: [],
        error: `Nu au fost identificate cataloage sau pagini web disponibile pentru ${context.retailerName}.`
      };
    }

    // Ordonăm prioritățile pentru Lidl & Auchan păstrând fallback-urile în coadă
    const orderedDocs = [...candidateDocs];
    if (retailerId === 'lidl') {
      orderedDocs.sort((a, b) => {
        const aScore = a.documentUrl.includes('ofertele-saptamanale') ? 0 : a.format === 'html' ? 1 : 2;
        const bScore = b.documentUrl.includes('ofertele-saptamanale') ? 0 : b.format === 'html' ? 1 : 2;
        return aScore - bScore;
      });
    } else if (retailerId === 'auchan') {
      orderedDocs.sort((a, b) => {
        const aScore = (a.documentUrl.includes('/promotii') || a.documentUrl.includes('oferte-si-promotii')) ? 0 : 1;
        const bScore = (b.documentUrl.includes('/promotii') || b.documentUrl.includes('oferte-si-promotii')) ? 0 : 1;
        return aScore - bScore;
      });
    }

    let bestProductOnlyResult: Awaited<ReturnType<typeof CatalogStagingManager.executeImportForDocument>> | null = null;
    let bestProductOnlyDoc: CatalogDocument | null = null;
    let lastFailureError: string | undefined;

    for (let idx = 0; idx < orderedDocs.length; idx++) {
      const candidateDoc = orderedDocs[idx];
      const isLastDoc = idx === orderedDocs.length - 1;
      StorageService.addCatalogDocument(candidateDoc);

      const res = await this.executeImportForDocument(candidateDoc, {
        autoPublishValidated: true,
        websiteUrl: context.websiteUrl,
        // Activăm fallback-ul sintetic doar la ultimul document dacă niciun document/site real nu a furnizat oferte
        disableSyntheticFallback: !isLastDoc
      });

      if (res.run.status !== 'failed' && res.offers.length > 0) {
        const isWebFallbackDoc = Boolean(
          res.usedWebsiteFallback ||
          context.synthesizedWebSource ||
          candidateDoc.id.includes('-web-') ||
          candidateDoc.sourcePageUrl !== candidateDoc.documentUrl && idx > 0 && orderedDocs[0].format === 'pdf'
        );
        return {
          success: true,
          retailerId,
          totalExtracted: res.run.totalRawExtracted,
          autoMatched: res.run.autoMatchedCount,
          needsReview: res.run.needsReviewCount,
          published: res.run.publishedCount,
          sampleOffers: res.offers.slice(0, 10),
          usedWebsiteFallback: isWebFallbackDoc,
          documentUrl: res.resolvedUrl || candidateDoc.documentUrl
        };
      }

      if (res.run.status === 'completed' && res.run.totalRawExtracted > 0 && !bestProductOnlyResult) {
        bestProductOnlyResult = res;
        bestProductOnlyDoc = candidateDoc;
      }

      if (res.error) {
        lastFailureError = res.error;
      }
    }

    if (bestProductOnlyResult && bestProductOnlyDoc) {
      return {
        success: true,
        retailerId,
        totalExtracted: bestProductOnlyResult.run.totalRawExtracted,
        autoMatched: bestProductOnlyResult.run.autoMatchedCount,
        needsReview: bestProductOnlyResult.run.needsReviewCount,
        published: bestProductOnlyResult.run.publishedCount,
        sampleOffers: [],
        usedWebsiteFallback: Boolean(bestProductOnlyResult.usedWebsiteFallback || context.synthesizedWebSource),
        documentUrl: bestProductOnlyResult.resolvedUrl || bestProductOnlyDoc.documentUrl,
        error: bestProductOnlyResult.error
      };
    }

    return {
      success: false,
      retailerId,
      totalExtracted: 0,
      autoMatched: 0,
      needsReview: 0,
      published: 0,
      sampleOffers: [],
      error: lastFailureError || `Importul pentru ${context.retailerName} nu a identificat oferte nici în catalog, nici pe pagina web oficială.`
    };
  }

  /**
   * Rulează importul automat pentru toți retailerii marcați ca activi
   */
  static async runActiveImports(requestedSourceIds?: string[]): Promise<{
    results: Array<{ retailerId: string; success: boolean; totalExtracted: number; published: number; usedWebsiteFallback?: boolean; error?: string }>;
    totalExtracted: number;
    totalPublished: number;
    totalSourcesProcessed: number;
  }> {
    const requestedSourceIdSet = requestedSourceIds ? new Set(requestedSourceIds) : null;
    const activeSources = (await this.getActiveCatalogSources()).filter(
      source => !requestedSourceIdSet || requestedSourceIdSet.has(source.id)
    );
    const activeRetailerIds = Array.from(new Set(activeSources.map(source => source.retailerId)));

    const results: Array<{ retailerId: string; success: boolean; totalExtracted: number; published: number; usedWebsiteFallback?: boolean; error?: string }> = [];
    let totalExtracted = 0;
    let totalPublished = 0;

    for (const rId of activeRetailerIds) {
      const retailerSourceIds = activeSources
        .filter(source => source.retailerId === rId)
        .map(source => source.id);
      const res = await this.runPilotImportForRetailer(rId, retailerSourceIds);
      results.push({
        retailerId: res.retailerId,
        success: res.success,
        totalExtracted: res.totalExtracted,
        published: res.published,
        usedWebsiteFallback: res.usedWebsiteFallback,
        error: res.error
      });
      totalExtracted += res.totalExtracted;
      totalPublished += res.published;
    }

    return { results, totalExtracted, totalPublished, totalSourcesProcessed: activeSources.length };
  }

  /**
   * Normalizare dimensiune ambalaj și calcul preț unitar
   */
  private static normalizePackaging(
    rawQty: number | undefined,
    rawUnit: string | undefined,
    rawTitle: string,
    effectivePrice: number
  ): {
    unitPrice: number;
    unitPriceMeasure: string;
    packageUnit: UnitType;
    packageWeight: number;
    weight?: number;
    volume?: number;
    packageSize?: string;
  } {
    let pkgSize = rawQty && rawQty > 0 ? rawQty : 1;
    let unit = (rawUnit || '').toLowerCase().trim();
    let safePkg: ReturnType<typeof PriceExtractor.extractPackagingSafely> = {};

    if (!rawQty || !rawUnit) {
      safePkg = PriceExtractor.extractPackagingSafely(rawTitle);
      if (safePkg.packageQuantity && safePkg.packageUnit) {
        pkgSize = safePkg.packageQuantity;
        unit = safePkg.packageUnit;
      }
    }

    let packageUnit: UnitType = 'buc';
    let unitPrice = effectivePrice;
    let measure = 'lei/buc';

    if (unit === 'g') {
      packageUnit = 'g';
      unitPrice = (effectivePrice / pkgSize) * 1000;
      measure = 'lei/kg';
    } else if (unit === 'kg') {
      packageUnit = 'kg';
      unitPrice = effectivePrice / pkgSize;
      measure = 'lei/kg';
    } else if (unit === 'ml') {
      packageUnit = 'ml';
      unitPrice = (effectivePrice / pkgSize) * 1000;
      measure = 'lei/l';
    } else if (unit === 'l') {
      packageUnit = 'l';
      unitPrice = effectivePrice / pkgSize;
      measure = 'lei/l';
    } else if (unit === 'pachet') {
      packageUnit = 'pachet';
      unitPrice = effectivePrice / pkgSize;
      measure = 'lei/buc';
    } else {
      packageUnit = 'buc';
      unitPrice = effectivePrice / pkgSize;
      measure = 'lei/buc';
    }

    unitPrice = Math.round(unitPrice * 100) / 100;

    return {
      unitPrice,
      unitPriceMeasure: measure,
      packageUnit,
      packageWeight: pkgSize,
      weight: safePkg.weight ?? ((packageUnit === 'g' || packageUnit === 'kg') ? pkgSize : undefined),
      volume: safePkg.volume ?? ((packageUnit === 'ml' || packageUnit === 'l') ? pkgSize : undefined),
      packageSize: safePkg.packageSize
    };
  }

  private static recordError(
    runId: string,
    documentId: string,
    retailerId: string,
    stage: CatalogImportError['stage'],
    message: string
  ): void {
    const err: CatalogImportError = {
      id: `cat-err-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      runId,
      documentId,
      retailerId,
      stage,
      message,
      createdAt: new Date().toISOString()
    };
    StorageService.addCatalogImportError(err);
  }
}
