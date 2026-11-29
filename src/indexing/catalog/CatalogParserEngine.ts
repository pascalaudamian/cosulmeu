// src/indexing/catalog/CatalogParserEngine.ts
// Motor unificat de parsare a cataloagelor (HTML, PDF, CSV, XML)

import * as cheerio from 'cheerio';
import { GoogleGenAI, Type } from '@google/genai';
import { CatalogFormat } from './catalogTypes.js';
import { validatePublicHttpUrl } from '../../utils/urlSecurity.js';
import { PriceExtractor, PriceProofType } from './PriceExtractor.js';
import { normalizeBrand } from '../../services/ProductNormalizationService.js';

export interface RawParsedOffer {
  rawTitle: string;
  rawBrand?: string;
  rawBarcode?: string;
  retailerSku?: string;
  rawCategory?: string;
  normalPrice: number;
  promoPrice?: number;
  loyaltyPrice?: number;
  effectivePrice: number;
  currency: string;
  priceType?: 'standard' | 'promotional' | 'loyalty_card' | 'b2b_wholesale';
  discountPercentage?: number;
  packageQuantity?: number;
  packageUnit?: string;
  weight?: number;
  volume?: number;
  packageSize?: string;
  priceProofType?: PriceProofType;
  unitPrice?: number;
  unitPriceMeasure?: string;
  isPromo: boolean;
  promoDetails?: string;
  loyaltyCardName?: string;
  loyaltyCardRequired?: boolean;
  validFrom?: string;
  validUntil?: string;
  imageUrl?: string;
  catalogUrl?: string;
  sourcePageUrl?: string;
  storeOrRegion?: string;
  targetAudience?: 'general' | 'horeca' | 'traders';
  confidenceScore: number;
}

export interface RawCatalogProduct {
  rawTitle: string;
  rawBrand?: string;
  rawCategory?: string;
  rawBarcode?: string;
  packageQuantity?: number;
  packageUnit?: string;
  imageUrl?: string;
  confidenceScore: number;
}

export interface ParseResult {
  success: boolean;
  offers: RawParsedOffer[];
  products?: RawCatalogProduct[];
  totalExtracted: number;
  format: CatalogFormat;
  ocrConfidence?: number;
  error?: string;
  warnings?: string[];
}

export class CatalogParserEngine {
  /**
   * Parsează automat conținutul în funcție de format
   */
  private static isPdfBuffer(buffer: Buffer): boolean {
    if (!buffer || buffer.length < 5) return false;
    return buffer.subarray(0, 16).toString('latin1').trimStart().startsWith('%PDF-');
  }

  private static detectImageMimeFromBuffer(buffer: Buffer): string | null {
    if (!buffer || buffer.length < 12) return null;
    if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
    if (
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    ) {
      return 'image/png';
    }
    if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
      return 'image/webp';
    }
    if (buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
      const brand = buffer.subarray(8, 12).toString('ascii');
      if (brand === 'avif' || brand === 'avis' || brand === 'mif1' || brand === 'heic') return 'image/avif';
    }
    return null;
  }

  /**
   * Parsează automat conținutul în funcție de format (HTML, PDF, API/JSON, CSV, XML, Imagine/OCR)
   */
  static async parseCatalog(
    content: Buffer | string,
    format: CatalogFormat,
    retailerId?: string,
    baseUrl?: string
  ): Promise<ParseResult> {
    try {
      const buffer = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;

      // Detectare automată PDF sau imagine după magic bytes, indiferent de formatul declarat
      if (this.isPdfBuffer(buffer) && format !== 'pdf') {
        return await CatalogParserEngine.parsePdfCatalog(buffer, retailerId, baseUrl);
      }

      const detectedImageMime = this.detectImageMimeFromBuffer(buffer);
      if (detectedImageMime || format === 'image') {
        const mime = detectedImageMime || 'image/jpeg';
        return await CatalogParserEngine.extractOffersWithGeminiMultimodal(buffer, mime, retailerId, baseUrl);
      }

      if (format === 'pdf') {
        const head = buffer.subarray(0, 512).toString('utf-8').trim().toLowerCase();
        if (!this.isPdfBuffer(buffer)) {
          if (head.startsWith('<!doctype') || head.startsWith('<html') || head.includes('<body') || head.includes('<head')) {
            return CatalogParserEngine.parseCatalog(buffer.toString('utf-8'), 'html', retailerId, baseUrl);
          }
          if (head.startsWith('{') || head.startsWith('[')) {
            return CatalogParserEngine.parseApiJsonCatalog(buffer.toString('utf-8'), retailerId, baseUrl);
          }
        }
        return await CatalogParserEngine.parsePdfCatalog(buffer, retailerId, baseUrl);
      } else if (format === 'api' || format === 'json') {
        const rawText = typeof content === 'string' ? content : content.toString('utf-8');
        const trimmed = rawText.trim();
        if (trimmed.startsWith('<') && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
          if (trimmed.toLowerCase().startsWith('<?xml') && !trimmed.toLowerCase().includes('<html')) {
            return CatalogParserEngine.parseXmlCatalog(rawText, baseUrl);
          }
          return CatalogParserEngine.parseHtmlCatalog(rawText, retailerId, baseUrl);
        }
        const apiRes = CatalogParserEngine.parseApiJsonCatalog(rawText, retailerId, baseUrl);
        return { ...apiRes, format };
      } else if (format === 'html') {
        const htmlText = typeof content === 'string' ? content : content.toString('utf-8');
        const trimmed = htmlText.trim();
        if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && !trimmed.includes('<html') && !trimmed.includes('<!DOCTYPE')) {
          if (retailerId === 'mega-image') {
            const megaRes = CatalogParserEngine.parseMegaImageCatalog(htmlText, baseUrl);
            if (megaRes.offers.length > 0) return megaRes;
          }
          if (retailerId === 'auchan') {
            const auchanRes = CatalogParserEngine.parseAuchanOnlineStore(htmlText, baseUrl);
            if (auchanRes.offers.length > 0) return auchanRes;
          }
          const jsonRes = CatalogParserEngine.parseApiJsonCatalog(htmlText, retailerId, baseUrl);
          if (jsonRes.offers.length > 0) return jsonRes;
        }
        if (retailerId === 'carrefour') {
          const res = CatalogParserEngine.parseCarrefourCatalog(htmlText, baseUrl);
          return res.offers.length > 0 ? res : CatalogParserEngine.parseHtmlCatalog(htmlText, retailerId, baseUrl);
        } else if (retailerId === 'penny') {
          const res = CatalogParserEngine.parsePennyCatalog(htmlText, baseUrl);
          return res.offers.length > 0 ? res : CatalogParserEngine.parseHtmlCatalog(htmlText, retailerId, baseUrl);
        } else if (retailerId === 'mega-image') {
          const res = CatalogParserEngine.parseMegaImageCatalog(htmlText, baseUrl);
          return res.offers.length > 0 ? res : CatalogParserEngine.parseHtmlCatalog(htmlText, retailerId, baseUrl);
        } else if (retailerId === 'auchan') {
          const res = CatalogParserEngine.parseAuchanOnlineStore(htmlText, baseUrl);
          return res.offers.length > 0 ? res : CatalogParserEngine.parseHtmlCatalog(htmlText, retailerId, baseUrl);
        }
        return CatalogParserEngine.parseHtmlCatalog(htmlText, retailerId, baseUrl);
      } else if (format === 'csv' || format === 'xlsx') {
        const csvText = typeof content === 'string' ? content : content.toString('utf-8');
        const res = CatalogParserEngine.parseCsvCatalog(csvText, baseUrl);
        return { ...res, format };
      } else if (format === 'xml') {
        const xmlText = typeof content === 'string' ? content : content.toString('utf-8');
        return CatalogParserEngine.parseXmlCatalog(xmlText, baseUrl);
      } else {
        return {
          success: false,
          offers: [],
          totalExtracted: 0,
          format,
          error: `Format nesuportat: ${format}`
        };
      }
    } catch (err: any) {
      return {
        success: false,
        offers: [],
        totalExtracted: 0,
        format,
        error: `Eroare la parsarea catalogului: ${err.message}`
      };
    }
  }

  private static parseNumericPrice(raw: unknown): number {
    if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? Number(raw.toFixed(2)) : 0;
    if (typeof raw !== 'string') return 0;
    return PriceExtractor.parseExplicitPriceField(raw) || 0;
  }

  private static resolveImageUrl(rawUrl?: unknown, baseUrl?: string): string | undefined {
    let candidate = '';
    if (Array.isArray(rawUrl)) {
      for (const item of rawUrl) {
        const resolved = this.resolveImageUrl(item, baseUrl);
        if (resolved) return resolved;
      }
      return undefined;
    }
    if (rawUrl && typeof rawUrl === 'object') {
      const obj = rawUrl as Record<string, unknown>;
      candidate = String(obj.url || obj.src || obj.imageUrl || obj.contentUrl || '').trim();
    } else if (typeof rawUrl === 'string') {
      candidate = rawUrl.trim();
    }

    if (!candidate) return undefined;
    const lower = candidate.toLowerCase();
    if (
      lower.startsWith('data:') ||
      lower.startsWith('javascript:') ||
      lower.startsWith('file:') ||
      lower.startsWith('vbscript:') ||
      lower.startsWith('blob:') ||
      lower.includes('1x1.') ||
      lower.includes('pixel.') ||
      lower.includes('spacer') ||
      lower.includes('blank.gif')
    ) {
      return undefined;
    }

    try {
      if (candidate.startsWith('//')) {
        candidate = `https:${candidate}`;
      }
      const resolved = baseUrl ? new URL(candidate, baseUrl) : new URL(candidate);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
        return undefined;
      }
      if (resolved.pathname.toLowerCase().endsWith('.svg')) {
        return undefined;
      }
      const safety = validatePublicHttpUrl(resolved.href);
      if (!safety.safe || !safety.normalizedUrl) {
        return undefined;
      }
      return safety.normalizedUrl;
    } catch {
      return undefined;
    }
  }

  private static extractCardImageUrl(
    $: cheerio.CheerioAPI,
    card: cheerio.Cheerio<any>,
    baseUrl?: string
  ): string | undefined {
    const imgs = card.find('img');
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs.eq(i);
      const attrs = [
        img.attr('data-src'),
        img.attr('data-lazy-src'),
        img.attr('data-original'),
        img.attr('data-image'),
        img.attr('src')
      ];
      for (const attr of attrs) {
        const resolved = this.resolveImageUrl(attr, baseUrl);
        if (resolved) return resolved;
      }
      const srcset = img.attr('data-srcset') || img.attr('srcset');
      if (srcset) {
        const firstSrc = srcset.split(',')[0]?.trim().split(/\s+/)[0];
        const resolved = this.resolveImageUrl(firstSrc, baseUrl);
        if (resolved) return resolved;
      }
    }

    const sources = card.find('picture source');
    for (let i = 0; i < sources.length; i++) {
      const srcset = sources.eq(i).attr('data-srcset') || sources.eq(i).attr('srcset');
      if (srcset) {
        const firstSrc = srcset.split(',')[0]?.trim().split(/\s+/)[0];
        const resolved = this.resolveImageUrl(firstSrc, baseUrl);
        if (resolved) return resolved;
      }
    }

    return undefined;
  }

  private static extractOffersFromJsonLdNode(node: any, offers: RawParsedOffer[], baseUrl?: string): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) {
        this.extractOffersFromJsonLdNode(child, offers, baseUrl);
      }
      return;
    }

    if (Array.isArray(node['@graph'])) {
      this.extractOffersFromJsonLdNode(node['@graph'], offers, baseUrl);
    }

    if (node.mainEntity) {
      this.extractOffersFromJsonLdNode(node.mainEntity, offers, baseUrl);
    }

    if (Array.isArray(node.itemListElement)) {
      for (const listEl of node.itemListElement) {
        this.extractOffersFromJsonLdNode(listEl?.item || listEl, offers, baseUrl);
      }
    }

    const rawType = node['@type'];
    const types = Array.isArray(rawType) ? rawType.map(String) : rawType ? [String(rawType)] : [];
    const isProduct = types.some(t => t === 'Product' || t === 'IndividualProduct');

    if ((isProduct || node.offers) && typeof node.name === 'string' && !PriceExtractor.isNoiseOrNonProductTitle(node.name)) {
      const rawOffers = Array.isArray(node.offers)
        ? node.offers
        : Array.isArray(node.offers?.offers)
          ? node.offers.offers
          : node.offers
            ? [node.offers]
            : [];
      const offerObj = rawOffers[0] || {};
      const price = this.parseNumericPrice(
        offerObj.price ?? offerObj.lowPrice ?? node.price
      );

      if (price > 0 && price < 50000) {
        const listPrice = this.parseNumericPrice(offerObj.highPrice ?? offerObj.priceSpecification?.price);
        const normalPrice = listPrice > price ? listPrice : price;
        const promoPrice = listPrice > price ? price : undefined;
        const imageUrl = this.resolveImageUrl(node.image, baseUrl);
        const pkg = PriceExtractor.extractPackagingSafely(node.name);
        const check = PriceExtractor.validateOfferPrice({
          title: node.name.trim(),
          normalPrice,
          promoPrice,
          effectivePrice: price,
          packageQuantity: pkg.packageQuantity,
          packageUnit: pkg.packageUnit,
          proofType: 'explicit_field'
        });

        if (check.status !== 'INVALID' && check.status !== 'MISSING') {
          offers.push({
            rawTitle: node.name.trim(),
            rawBrand: node.brand?.name || (typeof node.brand === 'string' ? node.brand : undefined),
            rawBarcode: node.gtin13 || node.gtin8 || node.gtin || node.sku,
            rawCategory: typeof node.category === 'string' ? node.category : undefined,
            normalPrice,
            promoPrice,
            effectivePrice: price,
            currency: offerObj.priceCurrency || 'RON',
            packageQuantity: pkg.packageQuantity,
            packageUnit: pkg.packageUnit,
            weight: pkg.weight,
            volume: pkg.volume,
            packageSize: pkg.packageSize,
            priceProofType: 'explicit_field',
            isPromo: Boolean(promoPrice || offerObj.discount || offerObj.priceValidUntil),
            validUntil: offerObj.priceValidUntil ? String(offerObj.priceValidUntil).slice(0, 10) : undefined,
            imageUrl,
            catalogUrl: node.url || offerObj.url,
            confidenceScore: 0.95
          });
        }
      }
    }
  }

  /**
   * Parsează cataloage HTML (inclusiv suport avansat pentru structura Lidl România și pagini web retaileri)
   */
  static parseHtmlCatalog(html: string, retailerId?: string, baseUrl?: string): ParseResult {
    const $ = cheerio.load(html);
    const offers: RawParsedOffer[] = [];
    const products: RawCatalogProduct[] = [];
    const warnings: string[] = [];

    // 1. Verificare JSON-LD structurat (inclusiv ItemList, OfferCatalog, @graph)
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const text = $(el).html();
        if (!text) return;
        const data = JSON.parse(text);
        this.extractOffersFromJsonLdNode(data, offers, baseUrl);
      } catch {
        // Ignorăm blocurile JSON-LD invalide
      }
    });

    // 2. Parsare specifică Lidl România dacă sunt detectate elemente de tip data-grid-data sau nuc-a-carousel-item
    const gridElements = $('[data-grid-data]');
    if (gridElements.length > 0) {
      gridElements.each((_, el) => {
        try {
          const rawAttr = $(el).attr('data-grid-data');
          if (!rawAttr) return;
          const parsed = JSON.parse(rawAttr);
          const data = Array.isArray(parsed) ? parsed[0] : parsed;
          if (!data) return;

          const title = data.fullTitle || data.title || data.keyfacts?.fullTitle || data.keyfacts?.title || $(el).find('h3, .article-title').text().trim();
          if (!title) return;

          let brand: string | undefined = undefined;
          if (typeof data.brand === 'string') {
            brand = data.brand;
          } else if (data.brand && typeof data.brand.name === 'string') {
            brand = data.brand.name;
          } else if (data.keyfacts?.brand) {
            brand = typeof data.keyfacts.brand === 'string' ? data.keyfacts.brand : data.keyfacts.brand?.name;
          }
          if (brand === '-' || brand === '') brand = undefined;

          // Extragere prețuri din regionsPrices (Lidl regional/național) sau direct din price
          let normalPrice = 0;
          let promoPrice: number | undefined = undefined;
          let loyaltyPrice: number | undefined = undefined;
          let rawPackaging: string | undefined = undefined;
          let validFrom = data.validFrom;
          let validUntil = data.validUntil;
          let isLidlPlus = false;
          let promoDetails: string | undefined = undefined;

          if (data.regionsPrices) {
            const reg1 = (data.regionsPrices['1'] || Object.values(data.regionsPrices)[0]) as any;
            if (reg1) {
              if (reg1.currentLidlPlusPrice) {
                isLidlPlus = true;
                const lp = reg1.currentLidlPlusPrice;
                const pVal = lp.price?.price;
                loyaltyPrice = typeof pVal === 'number' ? pVal : parseFloat(String(pVal || '').replace(',', '.'));
                rawPackaging = lp.price?.packaging?.text || lp.packaging?.text;
                validFrom = lp.price?.startDate?.slice(0, 10) || validFrom;
                validUntil = lp.price?.endDate?.slice(0, 10) || validUntil;

                if (lp.price?.basePrice?.text) {
                  const matchBase = lp.price.basePrice.text.match(/(\d+(?:[.,]\d+)?)\s*lei/i);
                  if (matchBase) {
                    normalPrice = parseFloat(matchBase[1].replace(',', '.'));
                  }
                }
                if (lp.highlightText || lp.price?.discount?.discountText) {
                  promoDetails = `Lidl Plus ${lp.highlightText || lp.price?.discount?.discountText}`;
                }
              } else if (reg1.currentPrice) {
                const cp = reg1.currentPrice;
                const p = typeof cp.price === 'number' ? cp.price : parseFloat(String(cp.price || '').replace(',', '.'));
                if (!isNaN(p) && p > 0) normalPrice = p;
                rawPackaging = cp.packaging?.text;
                validFrom = cp.startDate?.slice(0, 10) || validFrom;
                validUntil = cp.endDate?.slice(0, 10) || validUntil;
                if (cp.discount?.price) {
                  promoPrice = typeof cp.discount.price === 'number' ? cp.discount.price : parseFloat(String(cp.discount.price).replace(',', '.'));
                }
              }
            }
          }

          // Fallback din data.price dacă nu a fost identificat prin regionsPrices
          if (normalPrice <= 0 && data.price?.price) {
            const p = typeof data.price.price === 'number' ? data.price.price : parseFloat(String(data.price.price).replace(',', '.'));
            if (!isNaN(p) && p > 0) normalPrice = p;
            if (data.price?.discount?.price) {
              promoPrice = parseFloat(String(data.price.discount.price).replace(',', '.'));
            }
            if (data.price?.loyaltyCardPrice) {
              loyaltyPrice = parseFloat(String(data.price.loyaltyCardPrice).replace(',', '.'));
              isLidlPlus = true;
            }
          }

          if (normalPrice <= 0 && loyaltyPrice && loyaltyPrice > 0) {
            normalPrice = loyaltyPrice;
          }

          // Fallback din DOM-ul cardului
          if (normalPrice <= 0) {
            const priceText = $(el).find('.m-price__price, .pricebox__price, .a-price').first().text().trim();
            const extractedDomPrice = PriceExtractor.extractPriceWithContext(priceText, { isPriceElement: true });
            normalPrice = extractedDomPrice.value || 0;
          }

          if (isNaN(normalPrice) || normalPrice <= 0) return;
          if (PriceExtractor.isNoiseOrNonProductTitle(title)) return;

          // Determinare gramaj / unitate în siguranță
          if (!rawPackaging) {
            rawPackaging = data.price?.packaging?.text || data.packaging || $(el).find('.m-price__subline, .pricebox__basic-quantity').text().trim();
          }

          const pkg = PriceExtractor.extractPackagingSafely(`${rawPackaging || ''} ${title}`);
          const pkgQty = pkg.packageQuantity;
          const pkgUnit = pkg.packageUnit;

          const effectivePrice = loyaltyPrice || promoPrice || normalPrice;
          if (isLidlPlus || Boolean(data.price?.loyaltyCardPrice || $(el).find('.lidl-plus, [data-loyalty]').length > 0)) {
            isLidlPlus = true;
          }

          const check = PriceExtractor.validateOfferPrice({
            title,
            normalPrice,
            promoPrice,
            loyaltyPrice,
            effectivePrice,
            packageQuantity: pkgQty,
            packageUnit: pkgUnit,
            proofType: 'price_selector'
          });
          if (check.status === 'INVALID' || check.status === 'MISSING') {
            warnings.push(`Ofertă Lidl respinsă la validare (${title}): ${check.reasons.join(' ')}`);
            return;
          }

          offers.push({
            rawTitle: title,
            rawBrand: brand,
            rawCategory: typeof data.category === 'string' ? data.category : (data.category?.name || 'Alimente'),
            normalPrice,
            promoPrice,
            loyaltyPrice,
            effectivePrice,
            currency: 'RON',
            packageQuantity: pkgQty,
            packageUnit: pkgUnit,
            weight: pkg.weight,
            volume: pkg.volume,
            packageSize: pkg.packageSize,
            priceProofType: 'price_selector',
            isPromo: Boolean(promoPrice || isLidlPlus || data.price?.discount),
            promoDetails: promoDetails || (isLidlPlus ? 'Preț exclusiv cu aplicația Lidl Plus' : promoPrice ? `Reducere promoțională de la ${normalPrice} lei` : undefined),
            loyaltyCardName: isLidlPlus ? 'Lidl Plus' : undefined,
            validFrom,
            validUntil,
            imageUrl: this.resolveImageUrl(data.image, baseUrl) || this.extractCardImageUrl($, $(el), baseUrl),
            confidenceScore: 0.95
          });
        } catch (err: any) {
          warnings.push(`Eroare la parsarea unui card Lidl: ${err.message}`);
        }
      });
    }

    // 2b. Parsare specifică Kaufland România (.k-product-tile) — separă strict prețul de .k-product-tile__unit-price (gramaj/volum)
    const kauflandTiles = $('.k-product-tile');
    if (kauflandTiles.length > 0) {
      const seenKaufland = new Set<string>();
      kauflandTiles.each((_, el) => {
        try {
          const tile = $(el);
          const subtitle = tile.find('.k-product-tile__subtitle').first().text().replace(/\s+/g, ' ').trim();
          const mainTitle = tile.find('.k-product-tile__title').first().text().replace(/\s+/g, ' ').trim();
          const rawTitle = subtitle && mainTitle && !mainTitle.toLowerCase().startsWith(subtitle.toLowerCase())
            ? `${subtitle} ${mainTitle}`.trim()
            : (mainTitle || subtitle).trim();

          if (!rawTitle || PriceExtractor.isNoiseOrNonProductTitle(rawTitle)) return;

          const subtitleBrandCheck = normalizeBrand(subtitle && mainTitle ? subtitle : undefined, rawTitle);
          const cleanKauflandBrand = subtitleBrandCheck.normalizedBrand || undefined;

          // Excludem explicit .k-product-tile__unit-price din prețuri; îl folosim strict pentru gramaj/ambalaj!
          const unitInfoText = tile.find('.k-product-tile__unit-price, .k-product-tile__base-price').first().text().trim();
          const currentPriceRaw = tile.find('.k-price-tag__price:not(.k-price-tag__old-price):not([class*="old"])').first().text().trim();
          const oldPriceRaw = tile.find('.k-price-tag__old-price').first().text().trim();
          const loyaltyPriceRaw = tile.find('.k-price-tag--loyalty .k-price-tag__price, .k-product-tile__loyalty-price').first().text().trim();

          const currentExtracted = PriceExtractor.extractPriceWithContext(currentPriceRaw, { isPriceElement: true });
          const oldExtracted = PriceExtractor.extractPriceWithContext(oldPriceRaw, { isPriceElement: true });
          const loyaltyExtracted = PriceExtractor.extractPriceWithContext(loyaltyPriceRaw, { isPriceElement: true });

          const pkg = PriceExtractor.extractPackagingSafely(`${unitInfoText} ${rawTitle}`);
          const currentPrice = currentExtracted.value || 0;
          const oldPrice = oldExtracted.value || 0;
          const loyaltyPrice = loyaltyExtracted.value || undefined;
          const effectivePrice = loyaltyPrice && loyaltyPrice > 0 ? loyaltyPrice : currentPrice;

          if (!effectivePrice || effectivePrice <= 0) {
            const pKey = rawTitle.toLowerCase();
            if (!seenKaufland.has(pKey)) {
              seenKaufland.add(pKey);
              products.push({
                rawTitle,
                rawBrand: cleanKauflandBrand,
                packageQuantity: pkg.packageQuantity,
                packageUnit: pkg.packageUnit,
                imageUrl: this.extractCardImageUrl($, tile, baseUrl || 'https://www.kaufland.ro'),
                confidenceScore: 0.7
              });
            }
            return;
          }

          const normalPrice = oldPrice > effectivePrice ? oldPrice : (currentPrice > effectivePrice ? currentPrice : effectivePrice);
          const promoPrice = !loyaltyPrice && normalPrice > effectivePrice ? effectivePrice : undefined;
          const check = PriceExtractor.validateOfferPrice({
            title: rawTitle,
            normalPrice,
            promoPrice,
            loyaltyPrice,
            effectivePrice,
            packageQuantity: pkg.packageQuantity,
            packageUnit: pkg.packageUnit,
            rawPriceText: currentPriceRaw,
            proofType: currentExtracted.proofType
          });

          if (check.status === 'INVALID' || check.status === 'MISSING') {
            warnings.push(`Ofertă Kaufland respinsă (${rawTitle}): ${check.reasons.join(' ')}`);
            return;
          }

          const key = `${rawTitle.toLowerCase()}__${effectivePrice}`;
          if (seenKaufland.has(key)) return;
          seenKaufland.add(key);

          const discountTag = tile.find('.k-price-tag__discount').first().text().trim();
          const discNumMatch = discountTag.match(/(\d+)\s*%/);
          const discountPercentage = discNumMatch
            ? parseInt(discNumMatch[1], 10)
            : (normalPrice > effectivePrice ? Math.round(((normalPrice - effectivePrice) / normalPrice) * 100) : undefined);

          let unitPrice: number | undefined;
          let unitPriceMeasure: string | undefined;
          const basePerUnitMatch = unitInfoText.match(/1\s*(kg|l|buc)\s*=\s*(\d+(?:[.,]\d+)?)\s*(?:lei|ron)/i);
          if (basePerUnitMatch) {
            unitPrice = parseFloat(basePerUnitMatch[2].replace(',', '.'));
            unitPriceMeasure = `lei/${basePerUnitMatch[1].toLowerCase()}`;
          }

          offers.push({
            rawTitle,
            rawBrand: cleanKauflandBrand,
            normalPrice,
            promoPrice,
            loyaltyPrice,
            effectivePrice,
            currency: 'RON',
            priceType: loyaltyPrice ? 'loyalty_card' : promoPrice ? 'promotional' : 'standard',
            discountPercentage,
            packageQuantity: pkg.packageQuantity,
            packageUnit: pkg.packageUnit,
            weight: pkg.weight,
            volume: pkg.volume,
            packageSize: pkg.packageSize,
            unitPrice,
            unitPriceMeasure,
            priceProofType: currentExtracted.proofType,
            isPromo: Boolean(promoPrice || loyaltyPrice || discountTag),
            promoDetails: loyaltyPrice
              ? `Ofertă Kaufland Card${discountPercentage ? ` (-${discountPercentage}%)` : ''}`
              : (discountPercentage ? `Reducere Kaufland -${discountPercentage}%` : (discountTag || undefined)),
            loyaltyCardName: loyaltyPrice ? 'Kaufland Card' : undefined,
            loyaltyCardRequired: Boolean(loyaltyPrice),
            imageUrl: this.extractCardImageUrl($, tile, baseUrl || 'https://www.kaufland.ro'),
            confidenceScore: 0.94
          });
        } catch (err: any) {
          warnings.push(`Eroare parsare tile Kaufland: ${err.message}`);
        }
      });
    }

    // 2c. Extragere din stări JSON încorporate în paginile web moderne (__NEXT_DATA__, __NUXT__, __INITIAL_STATE__, <script type="application/json">)
    const embeddedOffers = this.extractEmbeddedJsonOffers($, retailerId, baseUrl);
    if (embeddedOffers.length > 0) {
      const existingKeys = new Set(offers.map(o => `${o.rawTitle.toLowerCase()}__${o.effectivePrice.toFixed(2)}`));
      for (const eo of embeddedOffers) {
        const key = `${eo.rawTitle.toLowerCase()}__${eo.effectivePrice.toFixed(2)}`;
        if (!existingKeys.has(key)) {
          existingKeys.add(key);
          offers.push(eo);
        }
      }
    }

    // 3. Parsare generică HTML carduri + tabele de prețuri (pentru orice pagină web de retailer sau catalog HTML)
    const seenKeys = new Set<string>(offers.map(o => `${o.rawTitle.toLowerCase()}__${o.effectivePrice.toFixed(2)}`));
    const seenTitles = new Set<string>(offers.map(o => o.rawTitle.toLowerCase()));

    $('.product-card, .product-item, .product-tile, .product-box, [data-product-id], [data-testid*="product"], [class*="product"], [class*="offer"], [class*="card"], article, li[class*="item"]').each((_, el) => {
      const card = $(el);
      // Nu re-parsăm containere dedicate care au fost deja extrase cu selectori exacți ai retailerului
      if (
        card.is('[data-grid-data], .k-product-tile, .product_info, [data-test="product-tile"]') ||
        card.find('[data-grid-data], .k-product-tile, .product_info, [data-test="product-tile"]').length > 0
      ) {
        return;
      }

      const title = card.find('h2, h3, h4, .product-name, .product-title, .title, .name, [data-qa="product-title"], [class*="title"], [class*="name"]').first().text().replace(/\s+/g, ' ').trim();
      if (title.length < 3 || PriceExtractor.isNoiseOrNonProductTitle(title)) return;

      const titleKey = title.toLowerCase();
      if (seenTitles.has(titleKey)) return;

      const currentPriceEl = card.find(
        '.current-price, .promo-price, .sale-price, [data-qa="price-current"], [class*="price"]:not([class*="old"]):not([class*="original"]):not([class*="strike"]):not([class*="unit"]):not([class*="base"]):not([class*="per-kg"]):not([class*="per-l"]):not([class*="weight"]):not([class*="qty"]), .pret, .valoare'
      ).first();
      const oldPriceEl = card.find('.old-price, .original-price, .cut-price, .pret-vechi, [data-qa="price-original"], [class*="old-price"], [class*="original-price"], del, s').first();
      const loyaltyPriceEl = card.find('.loyalty-price, .card-price, .pret-card, [data-qa="price-loyalty"]').first();

      const currentText = this.extractFormattedPriceText($, currentPriceEl);
      const oldText = this.extractFormattedPriceText($, oldPriceEl);
      const loyaltyText = this.extractFormattedPriceText($, loyaltyPriceEl);

      const currentRes = PriceExtractor.extractPriceWithContext(currentText, {
        isPriceElement: currentPriceEl.length > 0,
        requireCommercialContext: false
      });
      const oldRes = PriceExtractor.extractPriceWithContext(oldText, {
        isPriceElement: oldPriceEl.length > 0,
        requireCommercialContext: false
      });
      const loyaltyRes = PriceExtractor.extractPriceWithContext(loyaltyText, {
        isPriceElement: loyaltyPriceEl.length > 0,
        requireCommercialContext: false
      });

      const currentPrice = currentRes.value || 0;
      const oldPrice = oldRes.value || 0;
      const loyaltyPrice = loyaltyRes.value || 0;

      const effectivePrice = loyaltyPrice > 0 ? loyaltyPrice : currentPrice;
      if (!Number.isFinite(effectivePrice) || effectivePrice <= 0 || effectivePrice >= 50000) return;

      const normalPrice = oldPrice > effectivePrice ? oldPrice : (currentPrice > effectivePrice ? currentPrice : effectivePrice);
      const promoPrice = !loyaltyPrice && normalPrice > effectivePrice ? effectivePrice : undefined;
      const brand = card.find('.brand, .manufacturer, [data-qa="product-brand"]').first().text().trim() || undefined;
      const barcode = card.attr('data-ean') || card.attr('data-sku') || undefined;
      const imageUrl = this.extractCardImageUrl($, card, baseUrl);
      const pkg = PriceExtractor.extractPackagingSafely(title);

      const validation = PriceExtractor.validateOfferPrice({
        title,
        normalPrice,
        promoPrice,
        loyaltyPrice: loyaltyPrice > 0 ? loyaltyPrice : undefined,
        effectivePrice,
        packageQuantity: pkg.packageQuantity,
        packageUnit: pkg.packageUnit,
        rawPriceText: loyaltyPrice > 0 ? loyaltyText : currentText,
        proofType: loyaltyPrice > 0 ? loyaltyRes.proofType : currentRes.proofType
      });

      if (validation.status === 'INVALID' || validation.status === 'MISSING') {
        warnings.push(`Ofertă HTML generică respinsă (${title}): ${validation.reasons.join(' ')}`);
        return;
      }

      const promoBadge = card.find('.badge, .promo-label, .reducere, .discount-tag').first().text().trim();
      const isPromo = Boolean(promoPrice || loyaltyPrice || /reducere|promo|discount|oferta/i.test(card.text()));
      const key = `${titleKey}__${effectivePrice.toFixed(2)}`;
      if (seenKeys.has(key)) return;

      seenKeys.add(key);
      seenTitles.add(titleKey);
      offers.push({
        rawTitle: title,
        rawBrand: brand,
        rawBarcode: barcode,
        normalPrice,
        promoPrice,
        loyaltyPrice: loyaltyPrice > 0 ? loyaltyPrice : undefined,
        effectivePrice,
        currency: 'RON',
        priceType: loyaltyPrice > 0 ? 'loyalty_card' : promoPrice ? 'promotional' : 'standard',
        discountPercentage: normalPrice > effectivePrice ? Math.round(((normalPrice - effectivePrice) / normalPrice) * 100) : undefined,
        packageQuantity: pkg.packageQuantity,
        packageUnit: pkg.packageUnit,
        weight: pkg.weight,
        volume: pkg.volume,
        packageSize: pkg.packageSize,
        priceProofType: loyaltyPrice > 0 ? loyaltyRes.proofType : currentRes.proofType,
        isPromo,
        promoDetails: promoBadge || undefined,
        loyaltyCardName: loyaltyPrice > 0 && retailerId ? `${retailerId.toUpperCase()} Card` : undefined,
        loyaltyCardRequired: loyaltyPrice > 0,
        imageUrl,
        sourcePageUrl: baseUrl,
        confidenceScore: 0.78
      });
    });

    // 3b. Extragere din tabele HTML de oferte/prețuri (<tr> cu denumire + preț în celule)
    $('table tr').each((_, rowEl) => {
      const cells = $(rowEl).find('td');
      if (cells.length < 2) return;
      const cellTexts = cells.toArray().map(c => $(c).text().replace(/\s+/g, ' ').trim()).filter(Boolean);
      if (cellTexts.length < 2) return;

      let titleCell = '';
      let priceVal: number | null = null;
      let priceProof: PriceProofType = 'none';
      let rawPriceTxt = '';

      for (const txt of cellTexts) {
        const res = PriceExtractor.extractPriceWithContext(txt, { requireCommercialContext: true });
        if (res.value && res.value > 0 && priceVal === null) {
          priceVal = res.value;
          priceProof = res.proofType;
          rawPriceTxt = txt;
        } else if (!titleCell && txt.length >= 3 && !PriceExtractor.isNoiseOrNonProductTitle(txt) && !/^\d+(?:[.,]\d+)?\s*(?:lei|ron)?$/i.test(txt)) {
          titleCell = txt;
        }
      }

      if (!titleCell || !priceVal || priceVal <= 0 || priceVal >= 50000) return;
      const tKey = titleCell.toLowerCase();
      const k = `${tKey}__${priceVal.toFixed(2)}`;
      if (seenKeys.has(k) || seenTitles.has(tKey)) return;

      const pkg = PriceExtractor.extractPackagingSafely(titleCell);
      const check = PriceExtractor.validateOfferPrice({
        title: titleCell,
        normalPrice: priceVal,
        effectivePrice: priceVal,
        packageQuantity: pkg.packageQuantity,
        packageUnit: pkg.packageUnit,
        rawPriceText: rawPriceTxt,
        proofType: priceProof
      });
      if (check.status === 'INVALID' || check.status === 'MISSING') return;

      seenKeys.add(k);
      seenTitles.add(tKey);
      offers.push({
        rawTitle: titleCell,
        normalPrice: priceVal,
        effectivePrice: priceVal,
        currency: 'RON',
        packageQuantity: pkg.packageQuantity,
        packageUnit: pkg.packageUnit,
        weight: pkg.weight,
        volume: pkg.volume,
        packageSize: pkg.packageSize,
        priceProofType: priceProof,
        isPromo: /promo|reducere|oferta/i.test($(rowEl).text()),
        sourcePageUrl: baseUrl,
        confidenceScore: 0.74
      });
    });

    if (offers.length === 0) {
      const seenProducts = new Set<string>();
      $('[data-grid-data], [class*="product"], [class*="offer"], [class*="card"], article').each((_, el) => {
        let data: any = {};
        const rawAttr = $(el).attr('data-grid-data');
        if (rawAttr) {
          try { data = JSON.parse(rawAttr); data = Array.isArray(data) ? data[0] || {} : data; } catch { data = {}; }
        }
        const title = String(data.fullTitle || data.title || data.keyfacts?.fullTitle || $(el).find('h2, h3, h4, .article-title, [class*="title"], [class*="name"]').first().text() || '').trim();
        const key = title.toLowerCase();
        if (title.length < 3 || PriceExtractor.isNoiseOrNonProductTitle(title) || seenProducts.has(key)) return;
        seenProducts.add(key);
        const packaging = String(data.packaging || data.price?.packaging?.text || $(el).find('.m-price__subline, .pricebox__basic-quantity').text() || '');
        const pkg = PriceExtractor.extractPackagingSafely(`${packaging} ${title}`);
        products.push({
          rawTitle: title,
          rawBrand: typeof data.brand === 'string' ? data.brand : data.brand?.name,
          rawCategory: typeof data.category === 'string' ? data.category : data.category?.name,
          rawBarcode: data.gtin13 || data.gtin8 || data.sku,
          packageQuantity: pkg.packageQuantity,
          packageUnit: pkg.packageUnit,
          imageUrl: this.resolveImageUrl(data.image, baseUrl) || this.extractCardImageUrl($, $(el), baseUrl),
          confidenceScore: rawAttr ? 0.8 : 0.55
        });
      });

      if (products.length === 0) {
        const seenTitles = new Set<string>();
        $('script:not([type="application/ld+json"])').each((_, script) => {
          const source = $(script).html() || '';
          const titlePattern = /(?:fullTitle|productName|productTitle|name)\\s*["']?\\s*[:=]\\s*["']([^"']{3,160})["']/gi;
          let match: RegExpExecArray | null;
          while ((match = titlePattern.exec(source))) {
            const title = match[1].replace(/\\\\u0026/g, '&').trim();
            const key = title.toLowerCase();
            if (seenTitles.has(key) || PriceExtractor.isNoiseOrNonProductTitle(title) || /^(product|item|offer|category|brand)$/i.test(title)) continue;
            seenTitles.add(key);
            products.push({ rawTitle: title, confidenceScore: 0.45 });
          }
        });
      }
    }

    return {
      success: offers.length > 0,
      offers,
      products,
      totalExtracted: offers.length,
      format: 'html',
      warnings: warnings.length > 0 ? warnings : undefined
    };
  }

  /**
   * Reconstruiește textul de preț din elemente cu zecimale în <sup> / <span> (ex: 12<sup>99</sup> lei -> "12.99 lei")
   */
  private static extractFormattedPriceText($: cheerio.CheerioAPI, el: cheerio.Cheerio<any>): string {
    if (!el || el.length === 0) return '';
    const sup = el.find('sup, .decimals, .price-decimals, .cents, .bani').first();
    if (sup.length > 0) {
      const decDigits = sup.text().replace(/[^\d]/g, '');
      const clone = el.clone();
      clone.find('sup, .decimals, .price-decimals, .cents, .bani').remove();
      const intDigits = clone.text().replace(/[^\d]/g, '');
      if (intDigits && decDigits.length === 2) {
        const hasCurrency = /\b(?:lei|ron)\b/i.test(el.text());
        return `${intDigits}.${decDigits}${hasCurrency ? ' lei' : ''}`;
      }
    }
    return el.text().replace(/\s+/g, ' ').trim();
  }

  /**
   * Extrage oferte din stări JSON încorporate în pagini SSR/SPA (__NEXT_DATA__, __NUXT__, __INITIAL_STATE__, <script type="application/json">)
   */
  private static extractEmbeddedJsonOffers($: cheerio.CheerioAPI, retailerId?: string, baseUrl?: string): RawParsedOffer[] {
    const collected: RawParsedOffer[] = [];
    const seen = new Set<string>();

    const tryJsonPayload = (rawJson: string) => {
      try {
        const parsed = JSON.parse(rawJson);
        const res = this.parseApiJsonCatalogObject(parsed, retailerId, baseUrl);
        for (const o of res) {
          const k = `${o.rawTitle.toLowerCase()}__${o.effectivePrice.toFixed(2)}`;
          if (!seen.has(k)) {
            seen.add(k);
            collected.push(o);
          }
        }
      } catch {
        // ignore non-parseable embedded JSON
      }
    };

    $('script#__NEXT_DATA__, script[type="application/json"]:not([type="application/ld+json"])').each((_, script) => {
      const raw = $(script).html() || '';
      if (raw.length > 10 && raw.length < 8_000_000) {
        tryJsonPayload(raw);
      }
    });

    $('script:not([type]), script[type="text/javascript"]').each((_, script) => {
      const raw = $(script).html() || '';
      if (!raw || raw.length > 5_000_000) return;
      const stateMatch = raw.match(/window\.__(?:INITIAL_STATE__|PRELOADED_STATE__|NUXT__|APOLLO_STATE__|CATALOG_DATA__)__\s*=\s*(\{[\s\S]*\})\s*;?/);
      if (stateMatch && stateMatch[1]) {
        tryJsonPayload(stateMatch[1]);
      }
    });

    return collected;
  }

  /**
   * Parsează payload-uri JSON / API REST (inclusiv VTEX, Publitas, Schema.org, array-uri și structuri imbricate)
   */
  static parseApiJsonCatalog(jsonText: string, retailerId?: string, baseUrl?: string): ParseResult {
    try {
      const parsed = JSON.parse(jsonText);
      if (retailerId === 'mega-image' && (Array.isArray(parsed) || Array.isArray(parsed?.spreads))) {
        const megaRes = this.parseMegaImageCatalog(jsonText, baseUrl);
        if (megaRes.offers.length > 0) {
          return { ...megaRes, format: 'api' };
        }
      }
      if (retailerId === 'auchan' && (Array.isArray(parsed) || Array.isArray(parsed?.products))) {
        const hasVtexShape = (Array.isArray(parsed) ? parsed[0] : parsed?.products?.[0])?.items?.[0]?.sellers?.[0]?.commertialOffer;
        if (hasVtexShape) {
          const auchanRes = this.parseAuchanOnlineStore(jsonText, baseUrl);
          if (auchanRes.offers.length > 0) {
            return { ...auchanRes, format: 'api' };
          }
        }
      }

      const offers = this.parseApiJsonCatalogObject(parsed, retailerId, baseUrl);
      return {
        success: offers.length > 0,
        offers,
        totalExtracted: offers.length,
        format: 'api',
        error: offers.length === 0 ? 'Răspunsul JSON/API nu conține oferte cu denumire și preț valid.' : undefined
      };
    } catch (err: any) {
      return {
        success: false,
        offers: [],
        totalExtracted: 0,
        format: 'api',
        error: `JSON/API invalid: ${err.message}`
      };
    }
  }

  private static parseApiJsonCatalogObject(parsed: any, retailerId?: string, baseUrl?: string): RawParsedOffer[] {
    const offers: RawParsedOffer[] = [];
    const seen = new Set<string>();

    // Verifică întâi dacă există noduri Schema.org Product
    const jsonLdOffers: RawParsedOffer[] = [];
    this.extractOffersFromJsonLdNode(parsed, jsonLdOffers, baseUrl);
    for (const o of jsonLdOffers) {
      const k = `${o.rawTitle.toLowerCase()}__${o.effectivePrice.toFixed(2)}`;
      if (!seen.has(k)) {
        seen.add(k);
        offers.push(o);
      }
    }

    // Colectăm array-urile candidate de produse din obiectul JSON (max adâncime 5)
    const candidateItems: any[] = [];
    const visited = new Set<any>();
    const collectCandidates = (node: any, depth: number) => {
      if (!node || typeof node !== 'object' || depth > 5 || visited.has(node)) return;
      visited.add(node);
      if (Array.isArray(node)) {
        for (const el of node) {
          if (el && typeof el === 'object' && !Array.isArray(el)) {
            candidateItems.push(el);
          } else if (Array.isArray(el)) {
            collectCandidates(el, depth + 1);
          }
        }
        return;
      }
      const priorityKeys = ['items', 'products', 'offers', 'data', 'results', 'records', 'catalog', 'entries', 'rows', 'articles', 'hits', 'nodes', 'edges', 'props', 'pageProps'];
      for (const pk of priorityKeys) {
        if (pk in node) {
          collectCandidates(node[pk], depth + 1);
        }
      }
      if (depth <= 2) {
        for (const [k, v] of Object.entries(node)) {
          if (!priorityKeys.includes(k) && v && typeof v === 'object') {
            collectCandidates(v, depth + 1);
          }
        }
      }
    };
    collectCandidates(parsed, 0);

    for (const rawItem of candidateItems) {
      const item = rawItem?.node && typeof rawItem.node === 'object' ? rawItem.node : rawItem;
      if (!item || typeof item !== 'object') continue;

      // Suport VTEX direct în array API
      if (item.productName && item.items?.[0]?.sellers?.[0]?.commertialOffer) {
        const commOffer = item.items[0].sellers[0].commertialOffer;
        const vPrice = this.parseNumericPrice(commOffer.Price);
        if (vPrice > 0) {
          const listP = this.parseNumericPrice(commOffer.ListPrice);
          const normalPrice = listP > vPrice ? listP : vPrice;
          const pkg = PriceExtractor.extractPackagingSafely(String(item.productName));
          const title = String(item.productName).trim();
          const k = `${title.toLowerCase()}__${vPrice.toFixed(2)}`;
          if (!seen.has(k) && !PriceExtractor.isNoiseOrNonProductTitle(title)) {
            seen.add(k);
            offers.push({
              rawTitle: title,
              rawBrand: typeof item.brand === 'string' ? item.brand : undefined,
              rawBarcode: item.items[0].ean ? String(item.items[0].ean) : undefined,
              rawCategory: Array.isArray(item.categories) ? String(item.categories[0]) : undefined,
              normalPrice,
              promoPrice: normalPrice > vPrice ? vPrice : undefined,
              effectivePrice: vPrice,
              currency: 'RON',
              discountPercentage: normalPrice > vPrice ? Math.round(((normalPrice - vPrice) / normalPrice) * 100) : undefined,
              packageQuantity: pkg.packageQuantity,
              packageUnit: pkg.packageUnit,
              weight: pkg.weight,
              volume: pkg.volume,
              packageSize: pkg.packageSize,
              priceProofType: 'explicit_field',
              isPromo: normalPrice > vPrice,
              imageUrl: this.resolveImageUrl(item.items[0].images?.[0]?.imageUrl, baseUrl),
              sourcePageUrl: baseUrl,
              confidenceScore: 0.94
            });
          }
          continue;
        }
      }

      const titleRaw =
        item.rawTitle ??
        item.title ??
        item.name ??
        item.productName ??
        item.product_name ??
        item.denumire ??
        item.label ??
        item.keyfacts?.fullTitle ??
        item.keyfacts?.title;
      const title = typeof titleRaw === 'string' ? titleRaw.replace(/\s+/g, ' ').trim() : '';
      if (!title || title.length < 3 || PriceExtractor.isNoiseOrNonProductTitle(title)) continue;

      const rawLoyalty =
        item.loyaltyPrice ??
        item.loyalty_price ??
        item.cardPrice ??
        item.card_price ??
        item.pret_card ??
        item.prices?.loyalty;
      const rawPromo =
        item.promoPrice ??
        item.promo_price ??
        item.salePrice ??
        item.sale_price ??
        item.discountPrice ??
        item.discount_price ??
        item.prices?.promo ??
        item.prices?.sale;
      const rawEffective =
        item.effectivePrice ??
        item.effective_price ??
        item.currentPrice ??
        item.current_price ??
        item.price?.price ??
        item.price?.value ??
        item.price?.amount ??
        item.prices?.current ??
        item.price ??
        item.pret ??
        item.valoare ??
        item.amount;
      const rawNormal =
        item.normalPrice ??
        item.normal_price ??
        item.regularPrice ??
        item.regular_price ??
        item.listPrice ??
        item.list_price ??
        item.oldPrice ??
        item.old_price ??
        item.originalPrice ??
        item.original_price ??
        item.pret_normal ??
        item.pret_vechi ??
        item.prices?.regular ??
        item.prices?.old;

      const loyaltyPrice = this.parseNumericPrice(rawLoyalty) || undefined;
      const promoCandidate = this.parseNumericPrice(rawPromo) || undefined;
      const basePrice = this.parseNumericPrice(rawEffective);
      const normalCandidate = this.parseNumericPrice(rawNormal);

      const effectivePrice = loyaltyPrice || promoCandidate || basePrice;
      if (!effectivePrice || effectivePrice <= 0 || effectivePrice >= 50000) continue;

      const normalPrice = Math.max(normalCandidate || 0, basePrice || 0, effectivePrice);
      const promoPrice = !loyaltyPrice && (promoCandidate || (normalPrice > effectivePrice)) ? effectivePrice : undefined;

      const packagingHint = [
        item.packageSize,
        item.packaging,
        item.unit,
        item.packageUnit,
        item.gramaj,
        title
      ]
        .filter(Boolean)
        .join(' ');
      const pkg = PriceExtractor.extractPackagingSafely(packagingHint);
      const explicitQty = typeof item.packageQuantity === 'number' && item.packageQuantity > 0
        ? item.packageQuantity
        : (typeof item.quantity === 'number' && item.quantity > 0 ? item.quantity : pkg.packageQuantity);
      const explicitUnit = typeof item.packageUnit === 'string' && ['g', 'kg', 'ml', 'l', 'buc', 'pachet'].includes(item.packageUnit.toLowerCase())
        ? item.packageUnit.toLowerCase()
        : pkg.packageUnit;

      const check = PriceExtractor.validateOfferPrice({
        title,
        normalPrice,
        promoPrice,
        loyaltyPrice,
        effectivePrice,
        packageQuantity: explicitQty,
        packageUnit: explicitUnit,
        proofType: 'explicit_field'
      });
      if (check.status === 'INVALID' || check.status === 'MISSING') continue;

      const key = `${title.toLowerCase()}__${effectivePrice.toFixed(2)}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const disc = typeof item.discountPercentage === 'number'
        ? Math.round(item.discountPercentage)
        : (normalPrice > effectivePrice ? Math.round(((normalPrice - effectivePrice) / normalPrice) * 100) : undefined);

      offers.push({
        rawTitle: title,
        rawBrand: typeof item.rawBrand === 'string' ? item.rawBrand : (typeof item.brand === 'string' ? item.brand : item.brand?.name),
        rawBarcode: item.rawBarcode || item.ean || item.barcode || item.gtin || item.gtin13 || undefined,
        retailerSku: item.retailerSku || item.sku || (item.id ? String(item.id) : undefined),
        rawCategory: typeof item.rawCategory === 'string' ? item.rawCategory : (typeof item.category === 'string' ? item.category : item.category?.name),
        normalPrice,
        promoPrice,
        loyaltyPrice,
        effectivePrice,
        currency: String(item.currency || 'RON').toUpperCase(),
        priceType: loyaltyPrice ? 'loyalty_card' : promoPrice ? 'promotional' : 'standard',
        discountPercentage: disc,
        packageQuantity: explicitQty,
        packageUnit: explicitUnit,
        weight: pkg.weight,
        volume: pkg.volume,
        packageSize: pkg.packageSize,
        priceProofType: 'explicit_field',
        isPromo: Boolean(item.isPromo || promoPrice || loyaltyPrice || (disc && disc > 0)),
        promoDetails: typeof item.promoDetails === 'string' ? item.promoDetails : undefined,
        loyaltyCardName: typeof item.loyaltyCardName === 'string'
          ? item.loyaltyCardName
          : (loyaltyPrice && retailerId ? `${retailerId.toUpperCase()} Card` : undefined),
        loyaltyCardRequired: Boolean(loyaltyPrice || item.loyaltyCardRequired),
        validFrom: typeof item.validFrom === 'string' ? item.validFrom.slice(0, 10) : undefined,
        validUntil: typeof item.validUntil === 'string' ? item.validUntil.slice(0, 10) : undefined,
        imageUrl: this.resolveImageUrl(item.imageUrl ?? item.image ?? item.img ?? item.thumbnailUrl, baseUrl),
        catalogUrl: typeof item.catalogUrl === 'string' ? item.catalogUrl : (typeof item.url === 'string' ? item.url : baseUrl),
        sourcePageUrl: baseUrl,
        confidenceScore: 0.92
      });
    }

    return offers;
  }

  /**
   * Extragere multimodală prin Gemini (exclusiv server-side când GEMINI_API_KEY este configurat)
   * pentru PDF-uri scanate fără strat de text sau imagini de revistă promoțională (PNG/JPG/WEBP/AVIF).
   */
  static async extractOffersWithGeminiMultimodal(
    fileBuffer: Buffer,
    mimeType: string,
    retailerId?: string,
    baseUrl?: string
  ): Promise<ParseResult> {
    const format: CatalogFormat = mimeType === 'application/pdf' ? 'pdf' : 'image';
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return {
        success: false,
        offers: [],
        totalExtracted: 0,
        format,
        ocrConfidence: 0,
        error: mimeType === 'application/pdf'
          ? 'Documentul PDF pare scanat fără strat de text, iar GEMINI_API_KEY nu este configurat pe server pentru OCR multimodal.'
          : 'Extracția din imagini de revistă necesită configurarea GEMINI_API_KEY pe server.'
      };
    }

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build'
          }
        }
      });

      const response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: [
          {
            inlineData: {
              mimeType,
              data: fileBuffer.toString('base64')
            }
          },
          {
            text: `Extrage TOATE produsele comerciale cu preț clar vizibil în LEI/RON din acest catalog / revistă de supermarket${retailerId ? ` (${retailerId})` : ''}.
Reguli stricte:
- NU confunda gramajul/volumul/cantitatea (ex: 0,33 L, 500 g, 1 kg, 250 ml) sau procentul de reducere (-30%) cu prețul.
- Returnează prețurile numerice exacte (effectivePrice, normalPrice dacă există preț tăiat, loyaltyPrice dacă există preț cu card de fidelitate).
- Include brandul, cantitatea (ex: 500g, 1L) și perioada de valabilitate YYYY-MM-DD dacă sunt afișate.`
          }
        ],
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              offers: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    title: { type: Type.STRING },
                    brand: { type: Type.STRING },
                    packaging: { type: Type.STRING },
                    effectivePrice: { type: Type.NUMBER },
                    normalPrice: { type: Type.NUMBER },
                    loyaltyPrice: { type: Type.NUMBER },
                    discountPercentage: { type: Type.NUMBER },
                    loyaltyCardName: { type: Type.STRING },
                    validFrom: { type: Type.STRING },
                    validUntil: { type: Type.STRING }
                  },
                  required: ['title', 'effectivePrice']
                }
              }
            }
          }
        }
      });

      const rawJsonText = response.text;
      if (!rawJsonText) {
        return {
          success: false,
          offers: [],
          totalExtracted: 0,
          format,
          ocrConfidence: 20,
          error: 'OCR multimodal nu a returnat conținut JSON.'
        };
      }

      const parsed = JSON.parse(rawJsonText);
      const rows = Array.isArray(parsed?.offers) ? parsed.offers : (Array.isArray(parsed) ? parsed : []);
      const offers: RawParsedOffer[] = [];
      const seen = new Set<string>();

      for (const row of rows) {
        const title = String(row?.title || '').replace(/\s+/g, ' ').trim();
        const eff = typeof row?.effectivePrice === 'number' ? Number(row.effectivePrice.toFixed(2)) : 0;
        if (!title || title.length < 3 || PriceExtractor.isNoiseOrNonProductTitle(title) || eff <= 0 || eff >= 50000) continue;

        const norm = typeof row?.normalPrice === 'number' && row.normalPrice >= eff ? Number(row.normalPrice.toFixed(2)) : eff;
        const loy = typeof row?.loyaltyPrice === 'number' && row.loyaltyPrice > 0 ? Number(row.loyaltyPrice.toFixed(2)) : undefined;
        const pkg = PriceExtractor.extractPackagingSafely(`${row?.packaging || ''} ${title}`);

        const check = PriceExtractor.validateOfferPrice({
          title,
          normalPrice: norm,
          promoPrice: !loy && norm > eff ? eff : undefined,
          loyaltyPrice: loy,
          effectivePrice: eff,
          packageQuantity: pkg.packageQuantity,
          packageUnit: pkg.packageUnit,
          proofType: 'explicit_field'
        });
        if (check.status === 'INVALID' || check.status === 'MISSING') continue;

        const key = `${title.toLowerCase()}__${eff.toFixed(2)}`;
        if (seen.has(key)) continue;
        seen.add(key);

        offers.push({
          rawTitle: title,
          rawBrand: typeof row?.brand === 'string' && row.brand.trim() ? row.brand.trim() : undefined,
          normalPrice: norm,
          promoPrice: !loy && norm > eff ? eff : undefined,
          loyaltyPrice: loy,
          effectivePrice: eff,
          currency: 'RON',
          priceType: loy ? 'loyalty_card' : (norm > eff ? 'promotional' : 'standard'),
          discountPercentage: typeof row?.discountPercentage === 'number'
            ? Math.round(row.discountPercentage)
            : (norm > eff ? Math.round(((norm - eff) / norm) * 100) : undefined),
          packageQuantity: pkg.packageQuantity,
          packageUnit: pkg.packageUnit,
          weight: pkg.weight,
          volume: pkg.volume,
          packageSize: pkg.packageSize,
          priceProofType: 'explicit_field',
          isPromo: Boolean(loy || norm > eff),
          loyaltyCardName: typeof row?.loyaltyCardName === 'string' && row.loyaltyCardName.trim() ? row.loyaltyCardName.trim() : undefined,
          loyaltyCardRequired: Boolean(loy),
          validFrom: typeof row?.validFrom === 'string' ? row.validFrom.slice(0, 10) : undefined,
          validUntil: typeof row?.validUntil === 'string' ? row.validUntil.slice(0, 10) : undefined,
          sourcePageUrl: baseUrl,
          confidenceScore: 0.86
        });
      }

      return {
        success: offers.length > 0,
        offers,
        totalExtracted: offers.length,
        format,
        ocrConfidence: offers.length > 0 ? 86 : 25,
        error: offers.length === 0 ? 'Nu au fost identificate oferte valide prin OCR multimodal.' : undefined
      };
    } catch (err: any) {
      return {
        success: false,
        offers: [],
        totalExtracted: 0,
        format,
        ocrConfidence: 0,
        error: `Eroare OCR multimodal: ${err.message}`
      };
    }
  }

  /**
   * Parsează cataloage PDF (folosind pdf-parse, euristici extinse + fallback OCR multimodal Gemini pentru PDF-uri scanate)
   */
  static async parsePdfCatalog(pdfBuffer: Buffer, retailerId?: string, baseUrl?: string): Promise<ParseResult> {
    try {
      const hasPdfHeader = this.isPdfBuffer(pdfBuffer);
      let text = '';
      try {
        const pdfModule: any = await import('pdf-parse');
        if (pdfModule.PDFParse) {
          const parser = new pdfModule.PDFParse({ data: pdfBuffer });
          if (typeof parser.load === 'function') await parser.load();
          const res = await parser.getText();
          text = typeof res === 'string' ? res : res?.text || '';
        } else if (typeof pdfModule.default === 'function') {
          const res = await pdfModule.default(pdfBuffer);
          text = res?.text || '';
        }
      } catch {
        // Dacă nu este un PDF binar, permitem textul brut UTF-8 (ex. fallback de text); pentru PDF-uri binare nu corupem cu octeți raw
        text = hasPdfHeader ? '' : pdfBuffer.toString('utf-8');
      }

      if (!text.trim()) {
        if (hasPdfHeader && process.env.GEMINI_API_KEY?.trim()) {
          return await this.extractOffersWithGeminiMultimodal(pdfBuffer, 'application/pdf', retailerId, baseUrl);
        }
        return {
          success: false,
          offers: [],
          totalExtracted: 0,
          format: 'pdf',
          ocrConfidence: 10,
          error: 'Documentul PDF pare scanat fără strat de text (OCR absent) sau corupt.'
        };
      }

      // Respinge documente non-comerciale (rapoarte sustenabilitate, taxonomie UE, audituri ESG)
      if (/\b(?:Taxonomie\s+UE|Activit[ăa][țt]i\s+economice|Raport\s+(?:anual|de\s+sustenabilitate)|CCM\s*\d+(?:[.,]\d+)?|EU\s+Taxonomy)\b/i.test(text) && !/\b(?:lei|ron)\b/i.test(text)) {
        return {
          success: false,
          offers: [],
          totalExtracted: 0,
          format: 'pdf',
          ocrConfidence: 0,
          error: 'Documentul PDF pare un raport corporativ/sustenabilitate fără prețuri comerciale.'
        };
      }

      // Calcul scor încredere OCR/Text pe baza frecvenței termenilor specifici de retail
      const groceryKeywords = ['lei', 'ron', 'kg', 'buc', 'reducere', 'lapte', 'paine', 'carne', 'ulei', 'pret', 'oferta', 'feliat', 'bio'];
      let keywordHits = 0;
      const lowerText = text.toLowerCase();
      for (const kw of groceryKeywords) {
        if (lowerText.includes(kw)) keywordHits++;
      }
      const ocrConfidence = Math.min(100, Math.round((keywordHits / groceryKeywords.length) * 100) + 20);

      const lines = text.split('\n').map((l: string) => l.trim()).filter((l: string) => l.length > 0);
      const offers: RawParsedOffer[] = [];
      const products: RawCatalogProduct[] = [];
      const seenTitles = new Set<string>();

      // Euristică 1: Linii cu preț explicit și monedă ("4,99 lei", "12.50 RON") sau preț pe linia următoare după titlu
      const priceRegex = /(\d+(?:[.,]\d{1,2}))\s*(?:lei|ron)\b/i;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const match = line.match(priceRegex);

        if (match) {
          const extracted = PriceExtractor.extractPriceWithContext(line, { requireCommercialContext: true });
          const price = extracted.value;
          if (!price || price <= 0 || price > 50000) continue;

          let titleCandidate = line.replace(match[0], '').replace(/[.,\-_:;*]/g, ' ').trim();

          // Dacă titlul pe aceeași linie e prea scurt sau pare etichetă de preț ("Preț", "Doar"), combină cu linia precedentă
          if ((titleCandidate.length < 3 || /^(?:pret|preț|doar|acum|oferta|ofertă)$/i.test(titleCandidate)) && i > 0 && lines[i - 1].length >= 3) {
            titleCandidate = lines[i - 1];
          }

          if (titleCandidate.length >= 3 && !PriceExtractor.isNoiseOrNonProductTitle(titleCandidate)) {
            const pkg = PriceExtractor.extractPackagingSafely(titleCandidate);
            const check = PriceExtractor.validateOfferPrice({
              title: titleCandidate,
              normalPrice: price,
              effectivePrice: price,
              packageQuantity: pkg.packageQuantity,
              packageUnit: pkg.packageUnit,
              rawPriceText: match[0],
              proofType: extracted.proofType
            });
            if (check.status === 'INVALID' || check.status === 'MISSING') continue;

            const isPromo = /reducere|promo|discount|-?\d+%/i.test(line) || (i > 0 && /reducere|promo/i.test(lines[i - 1]));
            const normKey = titleCandidate.toLowerCase();
            if (!seenTitles.has(normKey)) {
              seenTitles.add(normKey);
              offers.push({
                rawTitle: titleCandidate,
                normalPrice: price,
                effectivePrice: price,
                currency: 'RON',
                packageQuantity: pkg.packageQuantity,
                packageUnit: pkg.packageUnit,
                weight: pkg.weight,
                volume: pkg.volume,
                packageSize: pkg.packageSize,
                priceProofType: extracted.proofType,
                isPromo,
                sourcePageUrl: baseUrl,
                confidenceScore: Math.round(ocrConfidence * 0.8) / 100
              });
            }
          }
          continue;
        }

        // Euristică 1b: Preț separat între linii (ex: "12" pe linia i, "99" + "lei" pe linia i+1 sau titlu urmat de "12,99")
        if (i >= 1 && i + 1 < lines.length && /^\d{1,4}$/.test(line) && /^\d{2}\s*(?:lei|ron)?$/i.test(lines[i + 1])) {
          const decDigits = lines[i + 1].match(/^(\d{2})/)?.[1];
          const joinedVal = decDigits ? Number.parseFloat(`${line}.${decDigits}`) : NaN;
          const titleCandidate = lines[i - 1];
          if (
            Number.isFinite(joinedVal) &&
            joinedVal > 0 &&
            joinedVal < 50000 &&
            titleCandidate.length >= 3 &&
            !PriceExtractor.isNoiseOrNonProductTitle(titleCandidate) &&
            !/^\d+(?:[.,]\d+)?$/.test(titleCandidate)
          ) {
            const pkg = PriceExtractor.extractPackagingSafely(titleCandidate);
            const check = PriceExtractor.validateOfferPrice({
              title: titleCandidate,
              normalPrice: joinedVal,
              effectivePrice: joinedVal,
              packageQuantity: pkg.packageQuantity,
              packageUnit: pkg.packageUnit,
              rawPriceText: `${line}.${decDigits} lei`,
              proofType: 'currency_label'
            });
            if (check.status !== 'INVALID' && check.status !== 'MISSING') {
              const normKey = titleCandidate.toLowerCase();
              if (!seenTitles.has(normKey)) {
                seenTitles.add(normKey);
                offers.push({
                  rawTitle: titleCandidate,
                  normalPrice: joinedVal,
                  effectivePrice: joinedVal,
                  currency: 'RON',
                  packageQuantity: pkg.packageQuantity,
                  packageUnit: pkg.packageUnit,
                  weight: pkg.weight,
                  volume: pkg.volume,
                  packageSize: pkg.packageSize,
                  priceProofType: 'currency_label',
                  isPromo: false,
                  sourcePageUrl: baseUrl,
                  confidenceScore: 0.82
                });
              }
            }
          }
        }
      }

      // Euristică 2: Cataloage de supermarket tip revistă/pliant (alimente, nealimentare, bricolaj, B2B)
      const disclaimers = [
        'limita stocului', 'consumului personal', 'toate imaginile', 'termeni si conditii',
        'studiu yougov', 'drepturi rezervate', 'oferta se aplica', 'reducerea este valabila',
        'declaratie', 'black friday', 'kaufland card', 'card fidelitate', 'pagina',
        'de plastic', 'taxonomie', 'activitati economice', 'valabila in perioada'
      ];

      const productKeywords = [
        'cafea', 'lapte', 'paine', 'pâine', 'carne', 'iaurt', 'ulei', 'bere', 'apa', 'apă',
        'orez', 'zahar', 'zahăr', 'faina', 'făină', 'cotlet', 'muschi', 'mușchi', 'salam',
        'cascaval', 'cașcaval', 'branza', 'brânză', 'unt', 'mere', 'banane', 'rosii', 'roșii',
        'cartofi', 'ceapa', 'ceapă', 'ciocolata', 'ciocolată', 'biscuiti', 'biscuiți', 'oua', 'ouă',
        'pui', 'somon', 'detergent', 'balsam', 'sampon', 'șampon', 'crenvursti', 'crenvurști',
        'sunca', 'șuncă', 'file', 'pulpe', 'porc', 'vita', 'vită', 'legume', 'fructe',
        'vin', 'suc', 'cola', 'ceai', 'smantana', 'smântână', 'kefir', 'pasta', 'paste',
        'ton', 'conserve', 'hartie', 'hârtie', 'prosop', 'servetele', 'șervețele', 'hrana', 'hrană',
        'tigaie', 'oala', 'oală', 'set', 'bormasina', 'bormașină', 'robot', 'aspirator', 'masina', 'mașină'
      ];

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const lower = line.toLowerCase();

        if (disclaimers.some(d => lower.includes(d)) || PriceExtractor.isNoiseOrNonProductTitle(line)) continue;
        if (line.length > 80 || line.length < 3) continue;

        const hasKeyword = productKeywords.some(kw => lower.includes(kw));
        const hasNextLineStandalonePrice = Boolean(lines[i + 1] && /^\d{1,4}[.,]\d{2}(?:\s*(?:lei|ron))?$/i.test(lines[i + 1]));
        if (!hasKeyword && !hasNextLineStandalonePrice) continue;

        // Căutare preț în proximitate (+/- 4 linii), interzicând liniile urmate de unități fizice (ex: "0,33" urmat de "L")
        let foundPrice: number | null = null;
        let foundProof: PriceProofType = 'none';
        let foundRawPrice = '';
        let promoPct: string | null = null;

        let pkgCtxText = line;
        for (let o = -2; o <= 2; o++) {
          if (lines[i + o]) pkgCtxText += ` ${lines[i + o]}`;
        }
        const pkg = PriceExtractor.extractPackagingSafely(pkgCtxText);

        for (let offset = -4; offset <= 4; offset++) {
          const idxNeighbor = i + offset;
          const neighbor = lines[idxNeighbor];
          if (!neighbor) continue;

          const nextNeighbor = lines[idxNeighbor + 1] || '';
          const joinedWithNext = `${neighbor} ${nextNeighbor}`.trim();
          // Dacă numărul este urmat de unitate fizică pe linia următoare (ex: "0,33" \n "L"), nu este preț!
          if (/^\d{1,4}(?:[.,]\d{1,2})?\s*(?:kg|gr|g|ml|cl|l|buc|role|%)\b/i.test(joinedWithNext)) {
            continue;
          }

          const neighborRes = PriceExtractor.extractPriceWithContext(neighbor, {
            requireCommercialContext: false,
            contextWindow: lines[idxNeighbor - 1] || ''
          });
          if (neighborRes.value !== null && neighborRes.value >= 0.5 && neighborRes.value <= 5000) {
            const qtyCheck = PriceExtractor.detectQuantityAsPrice({
              title: line,
              effectivePrice: neighborRes.value,
              packageQuantity: pkg.packageQuantity,
              packageUnit: pkg.packageUnit,
              rawPriceText: neighbor,
              proofType: neighborRes.proofType
            });
            if (!qtyCheck.isConfused) {
              foundPrice = neighborRes.value;
              foundProof = neighborRes.proofType;
              foundRawPrice = neighbor;
              break;
            }
          }

          const pctMatch = neighbor.match(/-(\d{1,2})%/);
          if (pctMatch) {
            promoPct = pctMatch[1];
          }
        }

        if (!foundPrice) {
          const productKey = line.toLowerCase();
          if (!seenTitles.has(productKey)) {
            seenTitles.add(productKey);
            products.push({
              rawTitle: line,
              rawBrand: i > 0 && lines[i - 1].length <= 30 ? lines[i - 1] : undefined,
              packageQuantity: pkg.packageQuantity,
              packageUnit: pkg.packageUnit,
              confidenceScore: Math.round(ocrConfidence * 0.6) / 100
            });
          }
          continue;
        }

        let brand: string | undefined = undefined;
        if (i > 0) {
          const prev = lines[i - 1];
          if (
            prev.length >= 2 &&
            prev.length <= 25 &&
            !disclaimers.some(d => prev.toLowerCase().includes(d)) &&
            !PriceExtractor.isNoiseOrNonProductTitle(prev) &&
            !/^\d+/.test(prev) &&
            !prev.includes('--')
          ) {
            brand = prev;
          }
        }

        let cleanTitle = (brand ? `${brand} ${line}` : line)
          .replace(/^-\d{1,2}%\s*/, '')
          .replace(/--\s*\d+\s*of\s*\d+\s*--/gi, '')
          .replace(/S\d+-[A-Z0-9_-]+/g, '')
          .trim();

        if (cleanTitle.length >= 3 && !disclaimers.some(d => cleanTitle.toLowerCase().includes(d)) && !PriceExtractor.isNoiseOrNonProductTitle(cleanTitle)) {
          const priceCheck = PriceExtractor.validateOfferPrice({
            title: cleanTitle,
            normalPrice: foundPrice,
            effectivePrice: foundPrice,
            packageQuantity: pkg.packageQuantity,
            packageUnit: pkg.packageUnit,
            rawPriceText: foundRawPrice,
            proofType: foundProof
          });
          if (priceCheck.status === 'INVALID' || priceCheck.status === 'MISSING') {
            continue;
          }

          const normKey = cleanTitle.toLowerCase();
          if (!seenTitles.has(normKey)) {
            seenTitles.add(normKey);
            offers.push({
              rawTitle: cleanTitle,
              rawBrand: brand,
              normalPrice: foundPrice,
              effectivePrice: foundPrice,
              currency: 'RON',
              packageQuantity: pkg.packageQuantity,
              packageUnit: pkg.packageUnit,
              weight: pkg.weight,
              volume: pkg.volume,
              packageSize: pkg.packageSize,
              priceProofType: foundProof,
              isPromo: Boolean(promoPct),
              sourcePageUrl: baseUrl,
              confidenceScore: 0.85
            });
          }
        }
      }

      if (offers.length === 0 && hasPdfHeader && process.env.GEMINI_API_KEY?.trim()) {
        const multimodalRes = await this.extractOffersWithGeminiMultimodal(pdfBuffer, 'application/pdf', retailerId, baseUrl);
        if (multimodalRes.offers.length > 0) {
          return multimodalRes;
        }
      }

      return {
        success: offers.length > 0,
        offers,
        products,
        totalExtracted: offers.length || products.length,
        format: 'pdf',
        ocrConfidence
      };
    } catch (err: any) {
      return {
        success: false,
        offers: [],
        totalExtracted: 0,
        format: 'pdf',
        ocrConfidence: 0,
        error: `Eroare la parsarea PDF: ${err.message}`
      };
    }
  }

  /**
   * Parsează catalogul oficial Carrefour Market & Promoții Săptămânale
   */
  static parseCarrefourCatalog(html: string, baseUrl?: string): ParseResult {
    const $ = cheerio.load(html);
    const offers: RawParsedOffer[] = [];
    const warnings: string[] = [];

    $('.product_info').each((_, el) => {
      try {
        const title = ($(el).find('.product_title span').first().text().trim() || $(el).find('.product_title').first().text().trim());
        if (!title || PriceExtractor.isNoiseOrNonProductTitle(title)) return;

        // Price wrappers
        const fullPriceInt = $(el).find('.Price_priceWrapperFull__HAvIg').first().text().trim().replace(/[^\d]/g, '');
        const decimalCurrency = $(el).find('.Price_priceWrapperDecimalCurrency__52Dsm').first().text().trim().replace(/[^\d]/g, '');
        const promoPriceNum = fullPriceInt
          ? parseFloat(decimalCurrency ? `${fullPriceInt}.${decimalCurrency.slice(0, 2)}` : fullPriceInt)
          : NaN;

        // Strike through price (regular price)
        const strikeInt = $(el).find('.Price_priceWrapperStrikeThrough__EvRr7 .Price_priceWrapperFull__HAvIg').text().trim().replace(/[^\d]/g, '');
        const strikeDec = $(el).find('.Price_priceWrapperStrikeThrough__EvRr7 .Price_priceWrapperDecimalCurrency__52Dsm').text().trim().replace(/[^\d]/g, '');
        const strikePriceNum = strikeInt
          ? parseFloat(strikeDec ? `${strikeInt}.${strikeDec.slice(0, 2)}` : strikeInt)
          : undefined;

        const isLoyalty = $(el).find('.PricesComponent_loyalty__Xl2Oq').length > 0;

        const normalPrice = strikePriceNum && !isNaN(strikePriceNum) ? strikePriceNum : promoPriceNum;
        const effectivePrice = !isNaN(promoPriceNum) && promoPriceNum > 0 ? promoPriceNum : normalPrice;
        let loyaltyPrice: number | undefined = undefined;

        if (isLoyalty) {
          loyaltyPrice = effectivePrice;
        }

        if (isNaN(effectivePrice) || effectivePrice <= 0) return;

        // Gramaj / volum din titlu în siguranță
        const pkg = PriceExtractor.extractPackagingSafely(title);
        const packageQuantity = pkg.packageQuantity;
        const packageUnit = pkg.packageUnit;

        const check = PriceExtractor.validateOfferPrice({
          title,
          normalPrice: normalPrice || effectivePrice,
          promoPrice: !isLoyalty && effectivePrice < normalPrice ? effectivePrice : undefined,
          loyaltyPrice,
          effectivePrice,
          packageQuantity,
          packageUnit,
          proofType: 'price_selector'
        });
        if (check.status === 'INVALID' || check.status === 'MISSING') return;

        let discountPercentage: number | undefined = undefined;
        if (normalPrice > effectivePrice) {
          discountPercentage = Math.round(((normalPrice - effectivePrice) / normalPrice) * 100);
        }

        let unitPrice: number | undefined = undefined;
        let unitPriceMeasure: string | undefined = undefined;
        if (packageQuantity && packageUnit) {
          if (packageUnit === 'g') {
            unitPrice = parseFloat(((effectivePrice / packageQuantity) * 1000).toFixed(2));
            unitPriceMeasure = 'lei/kg';
          } else if (packageUnit === 'kg') {
            unitPrice = parseFloat((effectivePrice / packageQuantity).toFixed(2));
            unitPriceMeasure = 'lei/kg';
          } else if (packageUnit === 'ml') {
            unitPrice = parseFloat(((effectivePrice / packageQuantity) * 1000).toFixed(2));
            unitPriceMeasure = 'lei/l';
          } else if (packageUnit === 'l') {
            unitPrice = parseFloat((effectivePrice / packageQuantity).toFixed(2));
            unitPriceMeasure = 'lei/l';
          }
        }

        const cardContainer = $(el).closest('.product_card, .product-card, .product_wrapper, article, li').first();
        const imageUrl =
          this.extractCardImageUrl($, $(el), baseUrl || 'https://carrefour.ro') ||
          (cardContainer.length > 0
            ? this.extractCardImageUrl($, cardContainer, baseUrl || 'https://carrefour.ro')
            : undefined);

        offers.push({
          rawTitle: title,
          normalPrice: normalPrice || effectivePrice,
          promoPrice: !isLoyalty && effectivePrice < normalPrice ? effectivePrice : undefined,
          loyaltyPrice,
          effectivePrice,
          currency: 'RON',
          priceType: isLoyalty ? 'loyalty_card' : (effectivePrice < normalPrice ? 'promotional' : 'standard'),
          discountPercentage,
          packageQuantity,
          packageUnit,
          weight: pkg.weight,
          volume: pkg.volume,
          packageSize: pkg.packageSize,
          priceProofType: 'price_selector',
          unitPrice,
          unitPriceMeasure,
          isPromo: effectivePrice < normalPrice || isLoyalty,
          promoDetails: isLoyalty
            ? 'Ofertă cu cardul de fidelitate Carrefour Act For Good'
            : (discountPercentage ? `Reducere promoțională -${discountPercentage}%` : undefined),
          loyaltyCardName: isLoyalty ? 'Act For Good' : undefined,
          loyaltyCardRequired: isLoyalty,
          imageUrl,
          storeOrRegion: 'Carrefour Market',
          targetAudience: 'general',
          confidenceScore: 0.95
        });
      } catch {
        // continue
      }
    });

    return {
      success: offers.length > 0,
      offers,
      totalExtracted: offers.length,
      format: 'html',
      warnings
    };
  }

  /**
   * Parsează catalogul de oferte săptămânale oficiale PENNY România
   */
  static parsePennyCatalog(html: string, baseUrl?: string): ParseResult {
    const $ = cheerio.load(html);
    const offers: RawParsedOffer[] = [];
    const warnings: string[] = [];

    $('[data-test="product-tile"]').each((_, el) => {
      try {
        const title = $(el).find('[data-test="product-title"]').text().trim();
        if (!title || PriceExtractor.isNoiseOrNonProductTitle(title)) return;
        const imageUrl = this.extractCardImageUrl($, $(el), baseUrl || 'https://www.penny.ro');

        const pieceDesc = $(el).find('[data-test="product-information-piece-description"]').text().trim();
        const validityText = $(el).find('[data-test="product-price-validity"]').text().trim();

        let validFrom: string | undefined = undefined;
        let validUntil: string | undefined = undefined;
        const dateMatches = validityText.match(/(\d{2}\.\d{2}\.\d{4})/g);
        if (dateMatches && dateMatches.length >= 2) {
          const [d1, m1, y1] = dateMatches[0].split('.');
          const [d2, m2, y2] = dateMatches[1].split('.');
          validFrom = `${y1}-${m1}-${d1}`;
          validUntil = `${y2}-${m2}-${d2}`;
        }

        let standardPrice = 0;
        let loyaltyPrice: number | undefined = undefined;

        $(el).find('[data-test="product-price-type"]').each((_, pt) => {
          const label = $(pt).find('[data-test="product-price-type-price-label"]').text().trim().toLowerCase();
          const valStr = $(pt).find('[data-test="product-price-type-value"] .ws-product-price-value__main').text().trim();
          const extracted = PriceExtractor.extractPriceWithContext(valStr, { isPriceElement: true });
          const num = extracted.value;
          if (num && num > 0) {
            if (label.includes('fără penny card') || label.includes('fara')) {
              standardPrice = num;
            } else if (label.includes('cu penny card')) {
              loyaltyPrice = num;
            } else if (standardPrice === 0) {
              standardPrice = num;
            }
          }
        });

        if (standardPrice === 0 && loyaltyPrice) {
          standardPrice = loyaltyPrice;
        }

        const effectivePrice = loyaltyPrice || standardPrice;
        if (isNaN(effectivePrice) || effectivePrice <= 0) return;

        const pkg = PriceExtractor.extractPackagingSafely(`${pieceDesc} ${title}`);
        const packageQuantity = pkg.packageQuantity;
        const packageUnit = pkg.packageUnit;

        const check = PriceExtractor.validateOfferPrice({
          title,
          normalPrice: standardPrice,
          promoPrice: !loyaltyPrice && effectivePrice < standardPrice ? effectivePrice : undefined,
          loyaltyPrice,
          effectivePrice,
          packageQuantity,
          packageUnit,
          proofType: 'price_selector'
        });
        if (check.status === 'INVALID' || check.status === 'MISSING') return;

        const unitPriceLabel = $(el).find('[data-test="product-price-type-label"]').first().text().trim();
        let unitPrice: number | undefined = undefined;
        let unitPriceMeasure: string | undefined = undefined;
        if (unitPriceLabel) {
          const upMatch = unitPriceLabel.match(/(\d+(?:[.,]\d+)?)\s*lei/i);
          if (upMatch) {
            unitPrice = parseFloat(upMatch[1].replace(',', '.'));
            unitPriceMeasure = unitPriceLabel.toLowerCase().includes('kg') ? 'lei/kg' : unitPriceLabel.toLowerCase().includes('l') ? 'lei/l' : 'lei/buc';
          }
        }

        let discountPercentage: number | undefined = undefined;
        if (loyaltyPrice && standardPrice > loyaltyPrice) {
          discountPercentage = Math.round(((standardPrice - loyaltyPrice) / standardPrice) * 100);
        }

        offers.push({
          rawTitle: title,
          normalPrice: standardPrice,
          promoPrice: !loyaltyPrice && effectivePrice < standardPrice ? effectivePrice : undefined,
          loyaltyPrice,
          effectivePrice,
          currency: 'RON',
          priceType: loyaltyPrice ? 'loyalty_card' : 'standard',
          discountPercentage,
          packageQuantity,
          packageUnit,
          weight: pkg.weight,
          volume: pkg.volume,
          packageSize: pkg.packageSize,
          priceProofType: 'price_selector',
          unitPrice,
          unitPriceMeasure,
          isPromo: Boolean(loyaltyPrice || (effectivePrice < standardPrice)),
          promoDetails: loyaltyPrice ? `Preț avantajos cu PENNY Card (-${discountPercentage || 0}%)` : undefined,
          loyaltyCardName: loyaltyPrice ? 'PENNY Card' : undefined,
          loyaltyCardRequired: Boolean(loyaltyPrice),
          validFrom,
          validUntil,
          imageUrl,
          storeOrRegion: 'PENNY România Național',
          targetAudience: 'general',
          confidenceScore: 0.98
        });
      } catch {
        // continue
      }
    });

    return {
      success: offers.length > 0,
      offers,
      totalExtracted: offers.length,
      format: 'html',
      warnings
    };
  }

  /**
   * Parsează revista promoțională și catalogul lunar Mega Image (Publitas spreads.json)
   */
  static parseMegaImageCatalog(content: string, baseUrl?: string): ParseResult {
    const offers: RawParsedOffer[] = [];
    const warnings: string[] = [];

    try {
      let spreads: any[] = [];
      const trimmed = content.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          spreads = Array.isArray(parsed) ? parsed : (parsed.spreads || []);
        } catch {
          // fallback
        }
      }

      if (spreads.length > 0) {
        for (const spread of spreads) {
          for (const page of (spread.pages || [])) {
            if (!page.text) continue;
            const text: string = page.text;
            // Respinge pagini din rapoarte corporative / ESG / Taxonomie UE (ex: CCM 7.3)
            if (/\b(?:Taxonomie\s+UE|Activit[ăa][țt]i\s+economice|Raport\s+(?:anual|de\s+sustenabilitate)|CCM\s*\d+(?:[.,]\d+)?|EBITDA|EU\s+Taxonomy)\b/i.test(text) && !/\bLEI\b/i.test(text)) {
              warnings.push('Pagină Publitas Mega Image ignorată (document corporativ/sustenabilitate, nu catalog de prețuri).');
              continue;
            }
            const pageImageUrl = this.resolveImageUrl(
              page.images?.[0]?.url || page.image || page.thumbnailUrl || spread.images?.[0]?.url,
              baseUrl || 'https://www.mega-image.ro'
            );
            const normalizedText = text.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
            const lines = normalizedText.split('\n').map((l: string) => l.trim()).filter(Boolean);

            let validFrom: string | undefined = undefined;
            let validUntil: string | undefined = undefined;
            const dateMatch = normalizedText.match(/(\d{2}\.\d{2})\s*[-–]\s*(\d{2}\.\d{2}\.(\d{4}))/);
            if (dateMatch) {
              const y = dateMatch[3];
              const [d1, m1] = dateMatch[1].split('.');
              const [d2, m2] = dateMatch[2].split('.');
              validFrom = `${y}-${m1}-${d1}`;
              validUntil = `${y}-${m2}-${d2}`;
            }

            for (let i = 0; i < lines.length; i++) {
              const line = lines[i];
              // Necesită explicit LEI/RON pe linie SAU linie decimală neatașată unei unități fizice
              const nextLine = lines[i + 1] || '';
              if (/^(?:kg|gr|g|ml|cl|l|buc|role|%)\b/i.test(nextLine)) continue;

              const priceMatch = line.match(/^(\d{1,4}(?:[.,]\d{2})?)\s*(LEI(?:\/BUC\.?|\/KG|\/L)?|RON)$/i)
                || (normalizedText.toUpperCase().includes('LEI') ? line.match(/^(\d{1,4}[.,]\d{2})$/) : null);

              if (priceMatch && i > 0) {
                const rawPrice = parseFloat(priceMatch[1].replace(',', '.'));
                const hasCurrencySuffix = Boolean(priceMatch[2]);
                if (rawPrice >= 0.2 && rawPrice < 5000) {
                  let title = lines[i - 1];
                  if (i > 1 && (lines[i - 1].startsWith('AMBALAT') || lines[i - 1].startsWith('CAL.') || lines[i - 1].match(/^\d+\s*(?:G|KG|ML|L|BUC)/i))) {
                    title = `${lines[i - 2]} ${lines[i - 1]}`;
                  }
                  if (
                    !title ||
                    PriceExtractor.isNoiseOrNonProductTitle(title) ||
                    title.includes('LEI') ||
                    title.includes('Nr.') ||
                    title.startsWith('DOAR') ||
                    title.includes('BUN PENTRU') ||
                    title.startsWith('-') ||
                    title.includes('%')
                  ) {
                    continue;
                  }

                  let loyaltyPrice: number | undefined = undefined;
                  let hasLoyalty = false;
                  let discount: number | undefined = undefined;

                  for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
                    const lookLine = lines[j];
                    if (lookLine.includes('CARD CONNECT') || lookLine.includes('CONNECT')) {
                      hasLoyalty = true;
                    }
                    const discMatch = lookLine.match(/-\s*(\d+)\s*%/);
                    if (discMatch) {
                      discount = parseInt(discMatch[1], 10);
                    }
                    // Preț secundar STRICT dacă are LEI/RON sau zecimal explicit după CARD CONNECT (fără p2 / 100!)
                    const pMatch = lookLine.match(/^(\d{1,4}(?:[.,]\d{2})?)\s*(LEI|RON)\b/i)
                      || (hasLoyalty ? lookLine.match(/^(\d{1,4}[.,]\d{2})$/) : null);
                    if (pMatch && !loyaltyPrice && j !== i) {
                      const p2 = parseFloat(pMatch[1].replace(',', '.'));
                      if (p2 >= 0.2 && p2 < 5000 && p2 !== rawPrice) {
                        loyaltyPrice = p2;
                      }
                    }
                  }

                  const pkg = PriceExtractor.extractPackagingSafely(title);
                  const effectivePrice = loyaltyPrice || rawPrice;
                  const validation = PriceExtractor.validateOfferPrice({
                    title,
                    normalPrice: rawPrice,
                    promoPrice: !hasLoyalty && loyaltyPrice && loyaltyPrice < rawPrice ? loyaltyPrice : undefined,
                    loyaltyPrice: hasLoyalty ? loyaltyPrice : undefined,
                    effectivePrice,
                    packageQuantity: pkg.packageQuantity,
                    packageUnit: pkg.packageUnit,
                    rawPriceText: line,
                    proofType: hasCurrencySuffix ? 'currency_label' : 'contextual_decimal'
                  });
                  if (validation.status === 'INVALID' || validation.status === 'MISSING') {
                    continue;
                  }

                  offers.push({
                    rawTitle: title,
                    normalPrice: rawPrice,
                    promoPrice: !hasLoyalty && loyaltyPrice && loyaltyPrice < rawPrice ? loyaltyPrice : undefined,
                    loyaltyPrice: hasLoyalty ? loyaltyPrice : undefined,
                    effectivePrice,
                    currency: 'RON',
                    priceType: hasLoyalty ? 'loyalty_card' : (effectivePrice < rawPrice ? 'promotional' : 'standard'),
                    discountPercentage: discount,
                    packageQuantity: pkg.packageQuantity,
                    packageUnit: pkg.packageUnit,
                    weight: pkg.weight,
                    volume: pkg.volume,
                    packageSize: pkg.packageSize,
                    priceProofType: hasCurrencySuffix ? 'currency_label' : 'contextual_decimal',
                    isPromo: hasLoyalty || Boolean(discount),
                    promoDetails: hasLoyalty
                      ? `Ofertă exclusivă cu Card Connect Mega Image (-${discount || 20}%)`
                      : (discount ? `Reducere -${discount}%` : undefined),
                    loyaltyCardName: hasLoyalty ? 'Card Connect' : undefined,
                    loyaltyCardRequired: hasLoyalty,
                    validFrom,
                    validUntil,
                    imageUrl: pageImageUrl,
                    storeOrRegion: 'Mega Image România',
                    targetAudience: 'general',
                    confidenceScore: 0.92
                  });
                }
              }
            }
          }
        }
      } else {
        return this.parseHtmlCatalog(content, 'mega-image', baseUrl);
      }
    } catch (err: any) {
      warnings.push(`Eroare la parsarea Publitas Mega Image: ${err.message}`);
    }

    const uniqueMap = new Map<string, RawParsedOffer>();
    for (const o of offers) {
      const key = `${o.rawTitle.toLowerCase()}-${o.effectivePrice}`;
      if (!uniqueMap.has(key)) {
        uniqueMap.set(key, o);
      }
    }

    const uniqueOffers = Array.from(uniqueMap.values());

    return {
      success: uniqueOffers.length > 0,
      offers: uniqueOffers,
      totalExtracted: uniqueOffers.length,
      format: 'html',
      warnings
    };
  }

  /**
   * Parsează produsele, prețurile și promoțiile direct din magazinul online oficial Auchan România (auchan.ro)
   * Suportă starea VTEX IO Apollo __STATE__, răspunsuri REST JSON (/api/catalog_system/pub/products/search)
   * și metadate Schema.org Product JSON-LD din paginile de produs.
   */
  static parseAuchanOnlineStore(content: Buffer | string, pageUrl?: string): ParseResult {
    const offers: RawParsedOffer[] = [];
    const warnings: string[] = [];
    const text = typeof content === 'string' ? content : content.toString('utf-8');
    const trimmed = text.trim();

    try {
      // 1. Încercare parsare directă dacă conținutul este un JSON array (de ex. din API-ul public de căutare VTEX)
      if (trimmed.startsWith('[') || (trimmed.startsWith('{') && !trimmed.includes('<html') && !trimmed.includes('<!DOCTYPE'))) {
        try {
          const parsed = JSON.parse(trimmed);
          const productList: any[] = Array.isArray(parsed) ? parsed : (parsed.products || parsed.items || []);
          if (productList.length > 0) {
            for (const p of productList) {
              if (!p || !p.productName) continue;
              const sku = p.items?.[0];
              if (!sku) continue;
              const seller = sku.sellers?.[0];
              const commOffer = seller?.commertialOffer;
              if (!commOffer || typeof commOffer.Price !== 'number') continue;

              const normalPrice = commOffer.ListPrice && commOffer.ListPrice > commOffer.Price
                ? commOffer.ListPrice
                : commOffer.Price;
              const effectivePrice = commOffer.Price;

              let isMyClub = false;
              let discountPercentage: number | undefined = undefined;
              let validFrom: string | undefined = undefined;
              let validUntil: string | undefined = undefined;
              let promoDetails: string | undefined = undefined;

              if (commOffer.discountHighlights && commOffer.discountHighlights.length > 0) {
                for (const dh of commOffer.discountHighlights) {
                  const dhName = dh.name || '';
                  promoDetails = dhName;
                  if (/myclub|blueloyalty/i.test(dhName)) {
                    isMyClub = true;
                    const dMatch = dhName.match(/BLUELOYALTY_(\d+(?:\.\d+)?)/i) || dhName.match(/(\d+)%\s*REDUCERE/i);
                    if (dMatch) discountPercentage = Math.round(parseFloat(dMatch[1]));
                    const dateMatch = dhName.match(/START-DATE_(\d{2}\/\d{2}\/\d{4})_END-DATE_(\d{2}\/\d{2}\/\d{4})/i);
                    if (dateMatch) {
                      const [m1, d1, y1] = dateMatch[1].split('/');
                      const [m2, d2, y2] = dateMatch[2].split('/');
                      validFrom = `${y1}-${m1}-${d1}`;
                      validUntil = `${y2}-${m2}-${d2}`;
                    }
                  }
                }
              }

              if (!discountPercentage && normalPrice > effectivePrice) {
                discountPercentage = Math.round(((normalPrice - effectivePrice) / normalPrice) * 100);
              }

              const pkg = PriceExtractor.extractPackagingSafely(p.productName);
              const packageQuantity = pkg.packageQuantity;
              const packageUnit = pkg.packageUnit;

              let unitPrice: number | undefined = undefined;
              let unitPriceMeasure: string | undefined = undefined;
              if (packageQuantity && packageUnit) {
                if (packageUnit === 'g') {
                  unitPrice = Math.round((effectivePrice / (packageQuantity / 1000)) * 100) / 100;
                  unitPriceMeasure = 'lei/kg';
                } else if (packageUnit === 'kg') {
                  unitPrice = Math.round((effectivePrice / packageQuantity) * 100) / 100;
                  unitPriceMeasure = 'lei/kg';
                } else if (packageUnit === 'ml') {
                  unitPrice = Math.round((effectivePrice / (packageQuantity / 1000)) * 100) / 100;
                  unitPriceMeasure = 'lei/l';
                } else if (packageUnit === 'l') {
                  unitPrice = Math.round((effectivePrice / packageQuantity) * 100) / 100;
                  unitPriceMeasure = 'lei/l';
                } else if (packageUnit === 'buc') {
                  unitPrice = Math.round((effectivePrice / packageQuantity) * 100) / 100;
                  unitPriceMeasure = 'lei/buc';
                }
              }

              const isPromo = isMyClub || Boolean(effectivePrice < normalPrice);
              const imageUrl = this.resolveImageUrl(sku.images?.[0]?.imageUrl, pageUrl || 'https://www.auchan.ro');
              const productUrl = p.link ? (p.link.startsWith('http') ? p.link : `https://www.auchan.ro${p.link}`) : undefined;

              offers.push({
                rawTitle: p.productName,
                rawBrand: p.brand,
                rawBarcode: sku.ean || undefined,
                rawCategory: p.categories?.[0] || undefined,
                normalPrice,
                promoPrice: !isMyClub && effectivePrice < normalPrice ? effectivePrice : undefined,
                loyaltyPrice: isMyClub ? effectivePrice : undefined,
                effectivePrice,
                currency: 'RON',
                priceType: isMyClub ? 'loyalty_card' : (effectivePrice < normalPrice ? 'promotional' : 'standard'),
                discountPercentage,
                packageQuantity,
                packageUnit,
                unitPrice,
                unitPriceMeasure,
                isPromo,
                promoDetails: isMyClub ? `Ofertă exclusivă cu Card MyCLUB Auchan (-${discountPercentage || 20}%)` : promoDetails,
                loyaltyCardName: isMyClub ? 'Card MyCLUB Auchan' : undefined,
                loyaltyCardRequired: isMyClub,
                validFrom,
                validUntil: validUntil || (commOffer.PriceValidUntil ? commOffer.PriceValidUntil.split('T')[0] : undefined),
                imageUrl,
                catalogUrl: productUrl,
                sourcePageUrl: pageUrl || 'https://www.auchan.ro/promotii',
                storeOrRegion: 'Magazin Online Național Auchan România',
                targetAudience: 'general',
                confidenceScore: 0.95
              });
            }
          }
        } catch {
          // continuă la parsarea HTML
        }
      }

      // 2. Extragere din HTML: State VTEX IO (__STATE__)
      const startTag = `data-varname="__STATE__">`;
      let startIdx = text.indexOf(startTag);
      if (startIdx === -1) {
        startIdx = text.indexOf(`data-var="__STATE__">`);
      }

      if (startIdx !== -1) {
        const scriptStart = text.indexOf('<script>', startIdx);
        const scriptEnd = text.indexOf('</script>', scriptStart);
        if (scriptStart !== -1 && scriptEnd !== -1) {
          try {
            const jsonText = text.substring(scriptStart + 8, scriptEnd);
            const state = JSON.parse(jsonText);
            const productKeys = Object.keys(state).filter(k => k.startsWith('Product:sp-') || (k.startsWith('Product:') && !k.includes('.')));

            for (const pKey of productKeys) {
              const p = state[pKey];
              if (!p || !p.productName) continue;

              const itemsRef = p['items({"filter":"ALL_AVAILABLE"})'] || p.items || [];
              if (!itemsRef.length) continue;

              const skuRef = itemsRef[0];
              const sku = (skuRef.id && state[skuRef.id]) ? state[skuRef.id] : skuRef;
              if (!sku) continue;

              const sellersRef = sku.sellers || [];
              if (!sellersRef.length) continue;

              const sellerRef = sellersRef[0];
              const seller = (sellerRef.id && state[sellerRef.id]) ? state[sellerRef.id] : sellerRef;
              if (!seller || !seller.commertialOffer) continue;

              const offerRef = seller.commertialOffer;
              const offer = (offerRef.id && state[offerRef.id]) ? state[offerRef.id] : offerRef;
              if (!offer || typeof offer.Price !== 'number') continue;

              let imageUrl: string | undefined = undefined;
              if (sku.images && sku.images.length > 0) {
                const imgRef = sku.images[0];
                const img = (imgRef.id && state[imgRef.id]) ? state[imgRef.id] : imgRef;
                if (img && img.imageUrl) {
                  imageUrl = this.resolveImageUrl(img.imageUrl, pageUrl || 'https://www.auchan.ro');
                }
              }

              let isMyClub = false;
              let discountPercentage: number | undefined = undefined;
              let validFrom: string | undefined = undefined;
              let validUntil: string | undefined = undefined;
              let promoDetails: string | undefined = undefined;

              if (offer.discountHighlights && offer.discountHighlights.length > 0) {
                for (const dhRef of offer.discountHighlights) {
                  const dh = (dhRef.id && state[dhRef.id]) ? state[dhRef.id] : dhRef;
                  if (dh && dh.name) {
                    promoDetails = dh.name;
                    if (/myclub|blueloyalty/i.test(dh.name)) {
                      isMyClub = true;
                      const dMatch = dh.name.match(/BLUELOYALTY_(\d+(?:\.\d+)?)/i) || dh.name.match(/(\d+)%\s*REDUCERE/i);
                      if (dMatch) discountPercentage = Math.round(parseFloat(dMatch[1]));
                      const dateMatch = dh.name.match(/START-DATE_(\d{2}\/\d{2}\/\d{4})_END-DATE_(\d{2}\/\d{2}\/\d{4})/i);
                      if (dateMatch) {
                        const [m1, d1, y1] = dateMatch[1].split('/');
                        const [m2, d2, y2] = dateMatch[2].split('/');
                        validFrom = `${y1}-${m1}-${d1}`;
                        validUntil = `${y2}-${m2}-${d2}`;
                      }
                    }
                  }
                }
              }

              const normalPrice = offer.ListPrice && offer.ListPrice > offer.Price ? offer.ListPrice : offer.Price;
              const effectivePrice = offer.Price;

              if (!discountPercentage && normalPrice > effectivePrice) {
                discountPercentage = Math.round(((normalPrice - effectivePrice) / normalPrice) * 100);
              }

              const pkg = PriceExtractor.extractPackagingSafely(p.productName);
              const packageQuantity = pkg.packageQuantity;
              const packageUnit = pkg.packageUnit;

              let unitPrice: number | undefined = undefined;
              let unitPriceMeasure: string | undefined = undefined;
              if (packageQuantity && packageUnit) {
                if (packageUnit === 'g') {
                  unitPrice = Math.round((effectivePrice / (packageQuantity / 1000)) * 100) / 100;
                  unitPriceMeasure = 'lei/kg';
                } else if (packageUnit === 'kg') {
                  unitPrice = Math.round((effectivePrice / packageQuantity) * 100) / 100;
                  unitPriceMeasure = 'lei/kg';
                } else if (packageUnit === 'ml') {
                  unitPrice = Math.round((effectivePrice / (packageQuantity / 1000)) * 100) / 100;
                  unitPriceMeasure = 'lei/l';
                } else if (packageUnit === 'l') {
                  unitPrice = Math.round((effectivePrice / packageQuantity) * 100) / 100;
                  unitPriceMeasure = 'lei/l';
                } else if (packageUnit === 'buc') {
                  unitPrice = Math.round((effectivePrice / packageQuantity) * 100) / 100;
                  unitPriceMeasure = 'lei/buc';
                }
              }

              const isPromo = isMyClub || Boolean(effectivePrice < normalPrice);
              const productUrl = p.link ? (p.link.startsWith('http') ? p.link : `https://www.auchan.ro${p.link}`) : undefined;

              offers.push({
                rawTitle: p.productName,
                rawBrand: p.brand,
                rawBarcode: sku.ean || undefined,
                rawCategory: p.categories?.json?.[0] || undefined,
                normalPrice,
                promoPrice: !isMyClub && effectivePrice < normalPrice ? effectivePrice : undefined,
                loyaltyPrice: isMyClub ? effectivePrice : undefined,
                effectivePrice,
                currency: 'RON',
                priceType: isMyClub ? 'loyalty_card' : (effectivePrice < normalPrice ? 'promotional' : 'standard'),
                discountPercentage,
                packageQuantity,
                packageUnit,
                unitPrice,
                unitPriceMeasure,
                isPromo,
                promoDetails: isMyClub ? `Ofertă exclusivă cu Card MyCLUB Auchan (-${discountPercentage || 20}%)` : promoDetails,
                loyaltyCardName: isMyClub ? 'Card MyCLUB Auchan' : undefined,
                loyaltyCardRequired: isMyClub,
                validFrom,
                validUntil: validUntil || (offer.PriceValidUntil ? offer.PriceValidUntil.split('T')[0] : undefined),
                imageUrl,
                catalogUrl: productUrl,
                sourcePageUrl: pageUrl || 'https://www.auchan.ro/promotii',
                storeOrRegion: 'Magazin Online Național Auchan România',
                targetAudience: 'general',
                confidenceScore: 0.95
              });
            }
          } catch (err: any) {
            warnings.push(`Eroare la parsarea __STATE__ Auchan: ${err.message}`);
          }
        }
      }

      // 3. Fallback Schema.org JSON-LD dacă nu au fost extrase oferte din __STATE__
      if (offers.length === 0 && text.includes('application/ld+json')) {
        const ldMatches = text.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g);
        if (ldMatches) {
          for (const m of ldMatches) {
            try {
              const contentInside = m.replace(/<script type="application\/ld\+json">|<\/script>/g, '').trim();
              const ld = JSON.parse(contentInside);
              const ldList = Array.isArray(ld) ? ld : [ld];
              for (const item of ldList) {
                if (item['@type'] === 'Product' && item.name && item.offers) {
                  const offerObj = Array.isArray(item.offers.offers) ? item.offers.offers[0] : item.offers;
                  const price = typeof offerObj?.price === 'number' ? offerObj.price : parseFloat(offerObj?.price || '0');
                  if (price > 0) {
                    offers.push({
                      rawTitle: item.name,
                      rawBrand: typeof item.brand === 'object' ? item.brand?.name : item.brand,
                      rawBarcode: item.sku || item.mpn || undefined,
                      normalPrice: price,
                      effectivePrice: price,
                      currency: offerObj?.priceCurrency || 'RON',
                      priceType: 'standard',
                      isPromo: false,
                      validUntil: offerObj?.priceValidUntil ? offerObj.priceValidUntil.split('T')[0] : undefined,
                      imageUrl: this.resolveImageUrl(item.image, pageUrl || 'https://www.auchan.ro'),
                      catalogUrl: item['@id'] || pageUrl,
                      sourcePageUrl: pageUrl || 'https://www.auchan.ro/',
                      storeOrRegion: 'Magazin Online Național Auchan România',
                      targetAudience: 'general',
                      confidenceScore: 0.90
                    });
                  }
                }
              }
            } catch {
              // ignore invalid JSON-LD block
            }
          }
        }
      }
    } catch (err: any) {
      warnings.push(`Eroare generală la parsarea magazinului online Auchan: ${err.message}`);
    }

    // Deduplicare
    const uniqueMap = new Map<string, RawParsedOffer>();
    for (const o of offers) {
      const key = `${o.rawTitle.toLowerCase()}-${o.effectivePrice}`;
      if (!uniqueMap.has(key)) {
        uniqueMap.set(key, o);
      }
    }
    const uniqueOffers = Array.from(uniqueMap.values());

    return {
      success: uniqueOffers.length > 0,
      offers: uniqueOffers,
      totalExtracted: uniqueOffers.length,
      format: 'html',
      warnings
    };
  }

  /**
   * Parsează cataloage în format CSV
   */
  static parseCsvCatalog(csvText: string, baseUrl?: string): ParseResult {
    const lines = csvText.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) {
      return { success: false, offers: [], totalExtracted: 0, format: 'csv', error: 'Fișier CSV fără rânduri de date.' };
    }

    const splitCsvRow = (row: string, sep: string): string[] => {
      const cells: string[] = [];
      let current = '';
      let inQuotes = false;
      for (let idx = 0; idx < row.length; idx++) {
        const ch = row[idx];
        if (ch === '"') {
          if (inQuotes && row[idx + 1] === '"') {
            current += '"';
            idx++;
          } else {
            inQuotes = !inQuotes;
          }
        } else if (!inQuotes && ch === sep) {
          cells.push(current.trim().replace(/^["']|["']$/g, ''));
          current = '';
        } else {
          current += ch;
        }
      }
      cells.push(current.trim().replace(/^["']|["']$/g, ''));
      return cells;
    };

    const firstLine = lines[0];
    const separator = firstLine.includes('\t') ? '\t' : firstLine.includes(';') ? ';' : ',';
    const header = splitCsvRow(firstLine.toLowerCase(), separator);
    const nameIdx = header.findIndex(h => h.includes('produs') || h.includes('name') || h.includes('denumire') || h.includes('title'));
    const priceIdx = header.findIndex(h => h === 'price' || h === 'pret' || h === 'valoare' || (!h.includes('normal') && (h.includes('pret') || h.includes('price'))));
    const normalPriceIdx = header.findIndex(h => h.includes('normal') || h.includes('vechi') || h.includes('original'));
    const barcodeIdx = header.findIndex(h => h.includes('barcode') || h.includes('ean') || h.includes('gtin') || h.includes('cod'));
    const brandIdx = header.findIndex(h => h.includes('brand') || h.includes('marca'));
    const imageIdx = header.findIndex(h => h.includes('image') || h.includes('imagine') || h.includes('img') || h.includes('poza') || h.includes('photo'));

    if (nameIdx === -1 || priceIdx === -1) {
      return { success: false, offers: [], totalExtracted: 0, format: 'csv', error: 'Coloanele "denumire" și "pret" nu au fost identificate în antetul CSV.' };
    }

    const offers: RawParsedOffer[] = [];

    for (let i = 1; i < lines.length; i++) {
      const cols = splitCsvRow(lines[i], separator);
      const title = cols[nameIdx];
      const rawPrice = cols[priceIdx];
      const price = PriceExtractor.parseExplicitPriceField(rawPrice);
      const parsedNormal = normalPriceIdx !== -1 ? PriceExtractor.parseExplicitPriceField(cols[normalPriceIdx]) : null;
      const normalPrice = parsedNormal && parsedNormal >= (price || 0) ? parsedNormal : price;

      if (title && !PriceExtractor.isNoiseOrNonProductTitle(title) && price !== null && price > 0) {
        const pkg = PriceExtractor.extractPackagingSafely(title);
        const check = PriceExtractor.validateOfferPrice({
          title,
          normalPrice: normalPrice ?? price,
          promoPrice: normalPrice && normalPrice > price ? price : undefined,
          effectivePrice: price,
          packageQuantity: pkg.packageQuantity,
          packageUnit: pkg.packageUnit,
          rawPriceText: rawPrice,
          proofType: 'explicit_field'
        });
        if (check.status === 'INVALID' || check.status === 'MISSING') continue;

        offers.push({
          rawTitle: title,
          rawBrand: brandIdx !== -1 ? cols[brandIdx] : undefined,
          rawBarcode: barcodeIdx !== -1 ? cols[barcodeIdx] : undefined,
          imageUrl: imageIdx !== -1 ? this.resolveImageUrl(cols[imageIdx], baseUrl) : undefined,
          normalPrice: normalPrice ?? price,
          promoPrice: normalPrice && normalPrice > price ? price : undefined,
          effectivePrice: price,
          currency: 'RON',
          packageQuantity: pkg.packageQuantity,
          packageUnit: pkg.packageUnit,
          weight: pkg.weight,
          volume: pkg.volume,
          packageSize: pkg.packageSize,
          priceProofType: 'explicit_field',
          isPromo: Boolean(normalPrice && normalPrice > price),
          confidenceScore: 0.95
        });
      }
    }

    return {
      success: offers.length > 0,
      offers,
      totalExtracted: offers.length,
      format: 'csv'
    };
  }

  /**
   * Parsează cataloage în format XML
   */
  static parseXmlCatalog(xmlText: string, baseUrl?: string): ParseResult {
    const $ = cheerio.load(xmlText, { xmlMode: true });
    const offers: RawParsedOffer[] = [];

    $('item, product, offer, element').each((_, el) => {
      const title = $(el).find('name, title, denumire').first().text().trim();
      const rawPrice = $(el).find('price, pret, valoare').first().text().trim();
      const price = PriceExtractor.parseExplicitPriceField(rawPrice);
      const barcode = $(el).find('barcode, ean, gtin').first().text().trim();
      const brand = $(el).find('brand, marca').first().text().trim();
      const rawImage = $(el).find('image, image_url, imageUrl, img, imagine, picture').first().text().trim();
      const imageUrl = this.resolveImageUrl(rawImage, baseUrl);

      if (title && !PriceExtractor.isNoiseOrNonProductTitle(title) && price !== null && price > 0) {
        const pkg = PriceExtractor.extractPackagingSafely(title);
        const check = PriceExtractor.validateOfferPrice({
          title,
          normalPrice: price,
          effectivePrice: price,
          packageQuantity: pkg.packageQuantity,
          packageUnit: pkg.packageUnit,
          rawPriceText: rawPrice,
          proofType: 'explicit_field'
        });
        if (check.status === 'INVALID' || check.status === 'MISSING') return;

        offers.push({
          rawTitle: title,
          rawBrand: brand || undefined,
          rawBarcode: barcode || undefined,
          imageUrl,
          normalPrice: price,
          effectivePrice: price,
          currency: 'RON',
          packageQuantity: pkg.packageQuantity,
          packageUnit: pkg.packageUnit,
          weight: pkg.weight,
          volume: pkg.volume,
          packageSize: pkg.packageSize,
          priceProofType: 'explicit_field',
          isPromo: false,
          confidenceScore: 0.95
        });
      }
    });

    return {
      success: offers.length > 0,
      offers,
      totalExtracted: offers.length,
      format: 'xml'
    };
  }
}
