// src/server/validation.ts
// Scheme Zod pentru validarea cererilor de audit și remediere prețuri

import { z } from 'zod';
import { validateBarcodeInput } from '../utils/barcodeGenerator.js';

export const priceAuditCategorySchema = z.enum([
  'anomalies',
  'confirmed_wrong',
  'suspect_unverified',
  'valid_verified',
  'isolated',
  'all'
]);

export const priceAuditQuerySchema = z.object({
  category: priceAuditCategorySchema.default('all'),
  retailerId: z.string().trim().max(64).default('toate'),
  search: z.string().trim().max(200).default(''),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(25)
});

export const remediationActionSchema = z.enum(['fix_price', 'isolate', 'verify']);

export const priceAuditRemediationItemSchema = z
  .object({
    offerId: z.string().trim().min(1, 'ID-ul ofertei este obligatoriu.').max(160),
    action: remediationActionSchema,
    newPrice: z.coerce.number().positive('Prețul nou trebuie să fie pozitiv.').max(50000).optional(),
    newNormalPrice: z.coerce.number().positive().max(50000).nullable().optional(),
    newPromoPrice: z.coerce.number().positive().max(50000).nullable().optional(),
    reason: z.string().trim().max(500).optional()
  })
  .superRefine((val, ctx) => {
    if (val.action === 'fix_price' && (val.newPrice === undefined || !Number.isFinite(val.newPrice) || val.newPrice <= 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['newPrice'],
        message: 'Pentru acțiunea fix_price este necesar un preț valid > 0.'
      });
    }
    if (
      val.newNormalPrice !== undefined &&
      val.newNormalPrice !== null &&
      val.newPromoPrice !== undefined &&
      val.newPromoPrice !== null &&
      val.newPromoPrice > val.newNormalPrice + 0.01
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['newPromoPrice'],
        message: 'Prețul promoțional nu poate depăși prețul normal.'
      });
    }
  });

export const priceAuditRemediationRequestSchema = z
  .object({
    dryRun: z.boolean().default(false),
    userEmail: z.string().trim().email().max(160).optional(),
    offerId: z.string().trim().min(1).max(160).optional(),
    action: remediationActionSchema.optional(),
    newPrice: z.coerce.number().positive().max(50000).optional(),
    newNormalPrice: z.coerce.number().positive().max(50000).nullable().optional(),
    newPromoPrice: z.coerce.number().positive().max(50000).nullable().optional(),
    reason: z.string().trim().max(500).optional(),
    items: z.array(priceAuditRemediationItemSchema).min(1).max(500).optional()
  })
  .superRefine((val, ctx) => {
    const hasBatch = Array.isArray(val.items) && val.items.length > 0;
    const hasSingle = Boolean(val.offerId && val.action);
    if (!hasBatch && !hasSingle) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Trebuie specificat fie un câmp items[], fie offerId și action.'
      });
    }
    if (hasSingle && val.action === 'fix_price' && (val.newPrice === undefined || !Number.isFinite(val.newPrice) || val.newPrice <= 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['newPrice'],
        message: 'Pentru fix_price trebuie furnizat newPrice > 0.'
      });
    }
    if (
      hasSingle &&
      val.newNormalPrice !== undefined &&
      val.newNormalPrice !== null &&
      val.newPromoPrice !== undefined &&
      val.newPromoPrice !== null &&
      val.newPromoPrice > val.newNormalPrice + 0.01
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['newPromoPrice'],
        message: 'Prețul promoțional nu poate depăși prețul normal.'
      });
    }
  });

export type PriceAuditQueryInput = z.infer<typeof priceAuditQuerySchema>;
export type PriceAuditRemediationItemInput = z.infer<typeof priceAuditRemediationItemSchema>;
export type PriceAuditRemediationRequestInput = z.infer<typeof priceAuditRemediationRequestSchema>;

// =========================================================================
// Receipt Scanner 2.0 Validation & Image Binary Security
// =========================================================================

export const ALLOWED_RECEIPT_IMAGE_MIMES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp'
] as const;

export const MAX_RECEIPT_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per page

export const receiptImagePayloadSchema = z.object({
  base64: z.string().min(32, 'Conținut imagine invalid sau gol.').max(15_000_000),
  mimeType: z.enum(ALLOWED_RECEIPT_IMAGE_MIMES).default('image/jpeg'),
  fileName: z.string().trim().max(180).optional()
});

export const scanReceiptRequestSchema = z
  .object({
    imageBase64: z.string().min(32).max(15_000_000).optional(),
    mimeType: z.string().trim().max(64).optional(),
    images: z.array(receiptImagePayloadSchema).min(1).max(6).optional(),
    qualityHints: z
      .object({
        isBlurry: z.boolean().optional(),
        blurScore: z.number().min(0).max(100).optional(),
        isOverexposed: z.boolean().optional(),
        isUnderexposed: z.boolean().optional()
      })
      .optional()
  })
  .superRefine((val, ctx) => {
    if (!val.imageBase64 && (!val.images || val.images.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Este necesară cel puțin o imagine a bonului fiscal (JPG, PNG sau WEBP).'
      });
    }
    if (val.mimeType && !ALLOWED_RECEIPT_IMAGE_MIMES.includes(val.mimeType.toLowerCase() as any)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mimeType'],
        message: 'Format imagine neacceptat. Acceptăm exclusiv JPG, JPEG, PNG și WEBP.'
      });
    }
  });

export const parseReceiptTextRequestSchema = z.object({
  rawOcrText: z.string().trim().min(5, 'Textul bonului este prea scurt.').max(50000),
  pagesText: z.array(z.string().max(30000)).max(6).optional(),
  ocrQuality: z
    .object({
      isBlurry: z.boolean().optional(),
      blurScore: z.number().min(0).max(100).optional(),
      isOverexposed: z.boolean().optional(),
      isUnderexposed: z.boolean().optional(),
      isTruncated: z.boolean().optional(),
      ocrTextConfidence: z.number().min(0).max(100).optional()
    })
    .optional()
});

export const receiptFieldProvenanceSchema = z.enum(['ocr', 'calculated', 'manual']);

export const receiptItemSaveSchema = z.object({
  id: z.string().trim().min(1).max(120),
  rawName: z.string().trim().min(1, 'Denumirea produsului este obligatorie.').max(255),
  normalizedName: z.string().trim().max(255).optional(),
  matchedProductId: z.string().trim().max(120).optional().nullable(),
  matchedProductName: z.string().trim().max(255).optional().nullable(),
  eanCode: z.string().trim().regex(/^\d{8,14}$/).optional().nullable(),
  internalCode: z.string().trim().max(64).optional().nullable(),
  quantity: z.coerce.number().positive('Cantitatea trebuie să fie > 0.').max(5000),
  unit: z.enum(['buc', 'kg', 'g', 'l', 'ml', 'pachet']).default('buc'),
  unitPrice: z.coerce.number().min(0, 'Prețul unitar nu poate fi negativ.').max(50000),
  totalPrice: z.coerce.number().min(0, 'Totalul liniei nu poate fi negativ.').max(100000),
  discount: z.coerce.number().min(0).max(50000).default(0),
  vatRate: z.coerce.number().min(0).max(30).optional().nullable(),
  isWeighted: z.boolean().optional(),
  isSgr: z.boolean().optional(),
  isCouponOrDiscountLine: z.boolean().optional(),
  confidence: z.enum(['high', 'medium', 'low']).default('medium'),
  confidenceScore: z.coerce.number().min(0).max(100).optional(),
  category: z.string().trim().max(80).optional(),
  provenance: z
    .object({
      rawName: receiptFieldProvenanceSchema.optional(),
      quantity: receiptFieldProvenanceSchema.optional(),
      unitPrice: receiptFieldProvenanceSchema.optional(),
      totalPrice: receiptFieldProvenanceSchema.optional(),
      discount: receiptFieldProvenanceSchema.optional(),
      matchedProductId: receiptFieldProvenanceSchema.optional()
    })
    .optional(),
  rawLineText: z.string().max(400).optional()
});

export const saveReceiptRequestSchema = z.object({
  receipt: z.object({
    id: z.string().trim().min(1).max(120),
    storeId: z.string().trim().min(1).max(80),
    storeName: z.string().trim().min(1).max(150),
    storeAddress: z.string().trim().max(250).optional().nullable(),
    fiscalNumber: z.string().trim().max(80).optional().nullable(),
    receiptNumber: z.string().trim().max(80).optional().nullable(),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data bonului trebuie să fie în format YYYY-MM-DD.'),
    time: z.string().trim().max(16).optional().nullable(),
    items: z.array(receiptItemSaveSchema).min(1, 'Bonul trebuie să conțină cel puțin un articol.').max(300),
    subtotal: z.coerce.number().min(0).max(200000),
    discountTotal: z.coerce.number().min(0).max(50000).default(0),
    couponsTotal: z.coerce.number().min(0).max(50000).optional(),
    sgrTotal: z.coerce.number().min(0).max(5000).optional(),
    vatTotal: z.coerce.number().min(0).max(50000).optional(),
    printedTotal: z.coerce.number().min(0).max(200000).optional(),
    calculatedTotal: z.coerce.number().min(0).max(200000).optional(),
    discrepancyAmount: z.coerce.number().min(0).max(200000).optional(),
    total: z.coerce.number().min(0).max(200000),
    currency: z.literal('RON').default('RON'),
    paymentMethod: z.string().trim().max(80).optional().nullable(),
    verifiedStatus: z.enum(['confirmed', 'draft']).default('confirmed'),
    validationStatus: z.enum(['VALID', 'NEEDS_REVIEW', 'INVALID']).optional(),
    validationReasons: z.array(z.string().max(400)).optional(),
    confidenceScores: z.record(z.string(), z.any()).optional(),
    rawOcrText: z.string().max(60000).optional().nullable(),
    originalExtractedData: z.record(z.string(), z.any()).optional().nullable(),
    userCorrections: z.record(z.string(), z.any()).optional().nullable(),
    contentFingerprint: z.string().trim().max(120).optional().nullable()
  }),
  images: z.array(receiptImagePayloadSchema).max(6).optional(),
  allowDuplicateOverride: z.boolean().default(false)
});

/**
 * Inspects decoded binary magic bytes and rejects SVG, HTML, scripts, or mismatched formats.
 */
export function validateReceiptImageBuffer(
  rawBase64OrDataUrl: string,
  declaredMime?: string
): {
  valid: boolean;
  buffer?: Buffer;
  detectedMime?: 'image/jpeg' | 'image/png' | 'image/webp';
  error?: string;
} {
  if (!rawBase64OrDataUrl || typeof rawBase64OrDataUrl !== 'string') {
    return { valid: false, error: 'Imaginea lipsește.' };
  }

  const trimmed = rawBase64OrDataUrl.trim();
  const dataUrlHeader = trimmed.match(/^data:([^;]+);base64,/i);
  if (dataUrlHeader) {
    const headerMime = dataUrlHeader[1].toLowerCase();
    if (!ALLOWED_RECEIPT_IMAGE_MIMES.includes(headerMime as any)) {
      return {
        valid: false,
        error: `Tipul MIME "${headerMime}" nu este permis. Acceptăm doar JPG, PNG și WEBP.`
      };
    }
  }

  if (declaredMime && !ALLOWED_RECEIPT_IMAGE_MIMES.includes(declaredMime.toLowerCase() as any)) {
    return {
      valid: false,
      error: `Tipul MIME declarat "${declaredMime}" nu este permis.`
    };
  }

  const pureBase64 = trimmed.replace(/^data:[^;]+;base64,/i, '').replace(/\s+/g, '');
  let buffer: Buffer;
  try {
    buffer = Buffer.from(pureBase64, 'base64');
  } catch {
    return { valid: false, error: 'Date Base64 corupte.' };
  }

  if (buffer.length < 16) {
    return { valid: false, error: 'Fișier imagine gol sau invalid.' };
  }
  if (buffer.length > MAX_RECEIPT_IMAGE_BYTES) {
    return { valid: false, error: 'Imaginea depășește limita de 10 MB per fotografie.' };
  }

  // Explicitly block disguised SVG / HTML / XML payloads
  const headText = buffer.subarray(0, Math.min(256, buffer.length)).toString('utf8').trimStart().toLowerCase();
  if (
    headText.startsWith('<svg') ||
    headText.startsWith('<?xml') ||
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<script') ||
    headText.includes('<svg')
  ) {
    return {
      valid: false,
      error: 'Conținut SVG/HTML detectat și blocat din motive de securitate.'
    };
  }

  // Magic-byte verification:
  // JPEG: FF D8 FF
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  // WEBP: "RIFF" .... "WEBP"
  const isWebp =
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP';

  if (isJpeg) return { valid: true, buffer, detectedMime: 'image/jpeg' };
  if (isPng) return { valid: true, buffer, detectedMime: 'image/png' };
  if (isWebp) return { valid: true, buffer, detectedMime: 'image/webp' };

  return {
    valid: false,
    error: 'Semnătura binară a fișierului nu corespunde unei imagini valide JPG, PNG sau WEBP.'
  };
}

// =========================================================================
// GDPR & Cookie Consent Validation Schemas
// =========================================================================

export const gdprConsentRecordSchema = z.object({
  visitorSessionId: z.string().trim().min(6).max(120),
  policyVersion: z.string().trim().min(2).max(64),
  bannerVersion: z.string().trim().min(2).max(64),
  consentMethod: z.enum(['banner_accept_all', 'banner_reject_optional', 'custom_preferences', 'withdrawal']),
  categories: z.object({
    necessary: z.literal(true).default(true),
    preferences: z.boolean().default(false),
    analytics: z.boolean().default(false),
    marketing: z.boolean().default(false)
  })
});

export const gdprProfileUpdateSchema = z.object({
  firstName: z.string().trim().max(80).optional().nullable(),
  lastName: z.string().trim().max(80).optional().nullable(),
  displayName: z.string().trim().max(120).optional().nullable(),
  email: z.string().trim().email('Adresa de email este invalidă.').max(160).optional(),
  phone: z.string().trim().max(32).optional().nullable(),
  city: z.string().trim().max(80).optional().nullable(),
  preferredLanguage: z.enum(['ro', 'en']).optional(),
  optionalNotificationsEnabled: z.boolean().optional(),
  marketingConsent: z.boolean().optional(),
  restrictionRequested: z.boolean().optional(),
  restrictionReason: z.string().trim().max(400).optional().nullable()
});

export const gdprRequestTypeSchema = z.enum([
  'access_data',
  'export_data',
  'rectification',
  'erasure_account',
  'erasure_optional_data',
  'restriction_processing',
  'objection',
  'withdraw_consent',
  'other'
]);

export const gdprRequestStatusSchema = z.enum([
  'noua',
  'in_verificare',
  'procesata',
  'respinsa_justificat'
]);

export const gdprRequestCreateSchema = z.object({
  requestType: gdprRequestTypeSchema,
  details: z.string().trim().max(1500).optional().nullable(),
  requestedFormat: z.enum(['json', 'csv']).optional().nullable()
});

export const gdprAdminRequestUpdateSchema = z.object({
  status: gdprRequestStatusSchema,
  adminResponse: z.string().trim().max(2000).optional().nullable()
});

export const gdprWithdrawConsentSchema = z.object({
  channels: z
    .array(z.enum(['email_marketing', 'optional_notifications', 'price_alerts', 'cookies_optional']))
    .min(1, 'Selectează cel puțin o categorie pentru retragere.')
});

export const gdprDeleteAccountSchema = z.object({
  confirmationText: z.string().trim().refine(val => val.toUpperCase() === 'STERGE CONTUL', {
    message: 'Trebuie să tastezi exact „STERGE CONTUL” pentru a confirma ștergerea ireversibilă.'
  }),
  password: z.string().min(1).max(200).optional(),
  reason: z.string().trim().max(500).optional().nullable()
});

// =========================================================================
// V1 Roadmap: Basket Optimizer & Price History Validation
// =========================================================================

export const basketItemInputSchema = z.object({
  id: z.string().trim().min(1).max(120),
  productId: z.string().trim().max(120).optional(),
  customName: z.string().trim().max(255).optional(),
  name: z.string().trim().min(1, 'Denumirea produsului este obligatorie.').max(255),
  brand: z.string().trim().max(120).optional(),
  category: z.string().trim().max(80).default('Alte produse'),
  quantity: z.coerce.number().positive('Cantitatea trebuie să fie > 0.').max(10000),
  unit: z.enum(['buc', 'kg', 'g', 'l', 'ml', 'pachet']).default('buc'),
  checked: z.boolean().default(false),
  notes: z.string().trim().max(400).optional(),
  barcode: z.string().trim().max(64).optional(),
  preferredBrand: z.string().trim().max(120).optional(),
  referencePrice: z.coerce.number().min(0).max(50000).optional(),
  estimatedPrice: z.coerce.number().min(0).max(50000).optional()
});

export const basketOptimizeOptionsSchema = z.object({
  useLoyaltyCards: z.boolean().optional(),
  useCoupons: z.boolean().optional(),
  maxStores: z.coerce.number().int().min(1).max(20).optional(),
  excludedStoreIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  favoriteStoreIds: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  includeStaleOffers: z.boolean().optional(),
  maxOfferAgeDays: z.coerce.number().int().min(1).max(90).optional(),
  region: z.string().trim().max(80).optional(),
  transportCostPerExtraStore: z.coerce.number().min(0).max(500).optional(),
  clientRevision: z.string().trim().max(160).optional()
});

export const basketOptimizeRequestSchema = z.object({
  listId: z.string().trim().max(120).optional(),
  listName: z.string().trim().max(160).optional(),
  items: z.array(basketItemInputSchema).max(200).default([]),
  options: basketOptimizeOptionsSchema.optional()
});

export const priceHistoryIntervalSchema = z
  .coerce
  .number()
  .int()
  .refine((v): v is 30 | 90 | 180 | 365 => [30, 90, 180, 365].includes(v), {
    message: 'Intervalul de istoric trebuie să fie 30, 90, 180 sau 365 zile.'
  });

export const priceHistoryProductParamSchema = z
  .string()
  .trim()
  .min(1, 'ID-ul produsului este obligatoriu.')
  .max(64, 'ID-ul produsului depășește lungimea maximă permisă.')
  .refine(val => !/[\s/\\<>'"`]/.test(val), {
    message: 'ID-ul produsului conține caractere nepermise.'
  });

export const priceHistoryQuerySchema = z.object({
  days: priceHistoryIntervalSchema.default(90),
  storeId: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(5000).default(2000),
  offset: z.coerce.number().int().min(0).max(50000).default(0)
});

export const priceAlertTypeSchema = z.enum(['below_target', 'any_drop', 'interval_low', 'product_watch']);

export const priceAlertCreateSchema = z
  .object({
    productId: z.string().trim().min(1, 'ID-ul produsului este obligatoriu.').max(64),
    alertType: priceAlertTypeSchema.default('below_target'),
    targetPrice: z.coerce.number().min(0.01, 'Prețul țintă trebuie să fie > 0.').max(50000).optional(),
    intervalDays: priceHistoryIntervalSchema.optional(),
    minDropPercent: z.coerce.number().min(0.1, 'Procentul minim de scădere trebuie să fie ≥ 0.1%.').max(90).optional(),
    cooldownHours: z.coerce.number().int().min(0).max(720).optional(),
    sourceListId: z.string().trim().uuid('ID-ul listei sursă este invalid.').optional()
  })
  .superRefine((val, ctx) => {
    if (val.alertType === 'below_target' && (val.targetPrice === undefined || val.targetPrice <= 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetPrice'],
        message: 'Pentru alerta cu prag de preț este necesar targetPrice > 0.'
      });
    }
  });

export const priceAlertUpdateSchema = z
  .object({
    alertType: priceAlertTypeSchema.optional(),
    targetPrice: z.coerce.number().min(0.01, 'Prețul țintă trebuie să fie > 0.').max(50000).optional(),
    intervalDays: priceHistoryIntervalSchema.nullable().optional(),
    minDropPercent: z.coerce.number().min(0.1).max(90).nullable().optional(),
    cooldownHours: z.coerce.number().int().min(0).max(720).nullable().optional(),
    isActive: z.boolean().optional()
  })
  .refine(
    val =>
      val.alertType !== undefined ||
      val.targetPrice !== undefined ||
      val.intervalDays !== undefined ||
      val.minDropPercent !== undefined ||
      val.cooldownHours !== undefined ||
      val.isActive !== undefined,
    { message: 'Trebuie furnizat cel puțin un câmp pentru actualizare.' }
  );

export const priceAlertsFromListSchema = z.object({
  alertType: priceAlertTypeSchema.default('below_target'),
  intervalDays: priceHistoryIntervalSchema.optional(),
  minDropPercent: z.coerce.number().min(0.1).max(90).optional(),
  cooldownHours: z.coerce.number().int().min(0).max(720).optional(),
  discountPercentForTarget: z.coerce.number().min(1).max(80).default(10)
});

// =========================================================================
// V2 Personal Assistant Validation Schemas
// =========================================================================

export const budgetSettingsUpdateSchema = z
  .object({
    monthlyBudget: z.coerce.number().min(0, 'Bugetul lunar nu poate fi negativ.').max(1000000).nullable().optional(),
    weeklyBudget: z.coerce.number().min(0, 'Bugetul săptămânal nu poate fi negativ.').max(250000).nullable().optional(),
    alertThresholdPct: z.coerce.number().int().min(10).max(100).optional()
  })
  .refine(
    val =>
      val.monthlyBudget !== undefined ||
      val.weeklyBudget !== undefined ||
      val.alertThresholdPct !== undefined,
    { message: 'Trebuie specificat cel puțin un parametru de buget.' }
  );

export const sharedListRoleSchema = z.enum(['owner', 'editor', 'viewer']);
export const sharedListInviteRoleSchema = z.enum(['editor', 'viewer']);

export const sharedListInviteCreateSchema = z.object({
  role: sharedListInviteRoleSchema.default('editor'),
  invitedEmail: z.string().trim().email('Adresa de email pentru invitație este invalidă.').max(160).optional().nullable(),
  expiresInHours: z.coerce.number().int().min(1).max(720).default(72),
  maxUses: z.coerce.number().int().min(1).max(25).default(5)
});

export const sharedListMemberRoleUpdateSchema = z.object({
  role: sharedListInviteRoleSchema
});

export const sharedListActivityCreateSchema = z.object({
  actionType: z.enum([
    'list_shared',
    'member_joined',
    'member_role_changed',
    'member_revoked',
    'item_added',
    'item_updated',
    'item_checked',
    'item_unchecked',
    'item_removed',
    'list_renamed'
  ]),
  targetName: z.string().trim().max(255).optional().nullable(),
  details: z.record(z.string(), z.any()).optional()
});

export const barcodeSuggestionCreateSchema = z.object({
  barcode: z
    .string()
    .trim()
    .transform(v => v.replace(/\D/g, ''))
    .refine(v => [8, 12, 13, 14].includes(v.length), {
      message: 'Codul de bare trebuie să conțină 8, 12, 13 sau 14 cifre (EAN/UPC).'
    }),
  proposedName: z.string().trim().min(2, 'Denumirea produsului este obligatorie.').max(200),
  proposedBrand: z.string().trim().max(120).optional().nullable(),
  category: z.enum([
    'Fructe și legume',
    'Lactate și ouă',
    'Carne și pește',
    'Panificație',
    'Băuturi',
    'Produse congelate',
    'Produse de bază',
    'Curățenie',
    'Igienă personală',
    'Alte produse'
  ]).default('Alte produse'),
  packageWeightOrVolume: z.coerce.number().positive().max(10000).optional().nullable(),
  packageUnit: z.enum(['buc', 'kg', 'g', 'l', 'ml', 'pachet']).optional().nullable(),
  observedStoreId: z.string().trim().max(64).optional().nullable(),
  observedPrice: z.coerce.number().positive('Prețul observat trebuie să fie > 0.').max(50000).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable()
});

export const assistantQueryRequestSchema = z.object({
  prompt: z.string().trim().min(2, 'Întrebarea către asistent este prea scurtă.').max(800),
  intent: z
    .enum([
      'budget_basket',
      'optimize_list',
      'list_promos',
      'cheaper_alternatives',
      'meal_plan_days',
      'general_guidance'
    ])
    .optional(),
  budgetLei: z.coerce.number().positive().max(100000).optional(),
  days: z.coerce.number().int().min(1).max(14).optional(),
  listId: z.string().trim().max(120).optional(),
  selectedProductId: z.string().trim().max(64).optional(),
  items: z.array(basketItemInputSchema).max(200).optional(),
  useLoyaltyCards: z.boolean().default(true)
});

// =========================================================================
// FAZA 1B: Shadow Matching Admin Validation Schemas
// =========================================================================

export const shadowMatchingQuerySchema = z.object({
  sampleLimit: z.coerce.number().int().min(3).max(50).default(15),
  maxCandidatesPerProduct: z.coerce.number().int().min(1).max(50).default(10),
  maxReportCandidates: z.coerce.number().int().min(10).max(2000).default(300),
  includeLowConfidence: z
    .enum(['true', 'false'])
    .optional()
    .transform(v => v === 'true'),
  includeSameRetailer: z
    .enum(['true', 'false'])
    .optional()
    .transform(v => v === 'true')
});

export const shadowMatchingPersistSchema = z.object({
  allowCategories: z
    .array(z.enum(['HIGH_CONFIDENCE', 'REVIEW']))
    .min(1)
    .max(2)
    .default(['HIGH_CONFIDENCE', 'REVIEW']),
  maxCandidates: z.coerce.number().int().min(1).max(500).default(200)
});

// =========================================================================
// FAZA 2: Human Review Panel Admin Validation Schemas
// =========================================================================

export const shadowReviewStatusFilterSchema = z.enum([
  'all',
  'pending_review',
  'confirmed_same_product',
  'confirmed_different_product',
  'needs_more_information',
  'dismissed'
]);

export const shadowReviewCategoryFilterSchema = z.enum([
  'inspectable',
  'HIGH_CONFIDENCE',
  'REVIEW',
  'BLOCKED',
  'LOW_CONFIDENCE',
  'all'
]);

export const shadowReviewListQuerySchema = z.object({
  decisionCategory: shadowReviewCategoryFilterSchema.default('inspectable'),
  reviewStatus: shadowReviewStatusFilterSchema.default('all'),
  retailer: z.string().trim().max(64).default('all'),
  category: z.string().trim().max(80).default('all'),
  search: z.string().trim().max(200).default(''),
  sort: z.enum(['score_desc', 'score_asc', 'generated_desc']).default('score_desc'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25)
});

export const shadowReviewDecisionSchema = z.object({
  status: z.enum([
    'confirmed_same_product',
    'confirmed_different_product',
    'needs_more_information',
    'dismissed',
    'pending_review'
  ]),
  reason: z.string().trim().min(3, 'Motivul deciziei este obligatoriu (minim 3 caractere).').max(600),
  notes: z.string().trim().max(1500).optional().nullable(),
  expectedVersion: z.coerce.number().int().min(0).max(1_000_000).optional()
});

export const shadowReviewAuditQuerySchema = z.object({
  candidateId: z.string().trim().max(80).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50)
});

// =========================================================================
// FAZA 5: Price Quality Monitoring & Admin Dashboard Validation Schemas
// =========================================================================

const isoDateOnlyRegex = /^\d{4}-\d{2}-\d{2}$/;
const isValidIsoCalendarDate = (val: string): boolean => {
  if (!isoDateOnlyRegex.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

const optionalCalendarIsoDateSchema = z
  .string()
  .trim()
  .refine(isValidIsoCalendarDate, { message: 'Dată calendaristică invalidă (YYYY-MM-DD).' })
  .optional();

export const qualityMonitoringStatusFilterSchema = z.enum([
  'all',
  'VERIFIED_RECENTLY',
  'VERIFIED',
  'STALE',
  'UNVERIFIED',
  'EXPIRED',
  'SUSPICIOUS'
]);

export const qualityMonitoringAnomalyTypeFilterSchema = z.enum([
  'all',
  'zero_or_negative_price',
  'extreme_price_outlier',
  'inconsistent_promotion',
  'incompatible_currency',
  'invalid_timestamp',
  'untrusted_demo_or_estimated_source',
  'unit_or_weight_conflict',
  'expired_offer_active',
  'invalid_canonical_identity',
  'conflicting_multi_source_prices'
]);

export const qualityMonitoringSeverityFilterSchema = z.enum([
  'all',
  'critical',
  'high',
  'medium',
  'low'
]);

export const qualityMonitoringInvestigationStatusSchema = z.enum([
  'open',
  'investigated',
  'confirmed_anomaly',
  'false_positive',
  'needs_source_check'
]);

export const qualityMonitoringOverviewQuerySchema = z.object({
  intervalDays: z.coerce.number().int().min(1).max(365).default(30),
  maxSample: z.coerce.number().int().min(50).max(5000).default(2000),
  refresh: z
    .enum(['true', 'false'])
    .optional()
    .transform(v => v === 'true')
});

export const qualityMonitoringRunSchema = z.object({
  intervalDays: z.coerce.number().int().min(1).max(365).default(30),
  maxSample: z.coerce.number().int().min(50).max(5000).default(2500)
});

export const qualityMonitoringAnomaliesQuerySchema = z.object({
  qualityStatus: qualityMonitoringStatusFilterSchema.default('all'),
  storeId: z.string().trim().max(64).default('all'),
  source: z.string().trim().max(64).default('all'),
  productQuery: z.string().trim().max(120).default(''),
  anomalyType: qualityMonitoringAnomalyTypeFilterSchema.default('all'),
  severity: qualityMonitoringSeverityFilterSchema.default('all'),
  investigationStatus: z
    .enum(['all', 'open', 'investigated', 'confirmed_anomaly', 'false_positive', 'needs_source_check'])
    .default('all'),
  intervalDays: z.coerce.number().int().min(1).max(365).default(30),
  fromDate: optionalCalendarIsoDateSchema,
  toDate: optionalCalendarIsoDateSchema,
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25)
});

export const qualityMonitoringRecordsQuerySchema = z.object({
  recordType: z.enum(['all', 'observations', 'offers', 'expired_offers']).default('all'),
  qualityStatus: qualityMonitoringStatusFilterSchema.default('all'),
  storeId: z.string().trim().max(64).default('all'),
  source: z.string().trim().max(64).default('all'),
  productQuery: z.string().trim().max(120).default(''),
  intervalDays: z.coerce.number().int().min(1).max(365).default(30),
  fromDate: optionalCalendarIsoDateSchema,
  toDate: optionalCalendarIsoDateSchema,
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25)
});

export const qualityMonitoringHistoryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20)
});

export const qualityMonitoringInvestigateSchema = z.object({
  investigationStatus: qualityMonitoringInvestigationStatusSchema,
  note: z
    .string()
    .trim()
    .min(3, 'Nota administrativă trebuie să conțină cel puțin 3 caractere.')
    .max(1000, 'Nota administrativă nu poate depăși 1000 de caractere.'),
  decision: z.string().trim().max(120).optional().nullable(),
  anomalyKey: z.string().trim().max(160).optional(),
  anomalyType: z.string().trim().max(64).optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low']).optional(),
  targetType: z.enum(['observation', 'offer', 'product']).optional(),
  observationId: z.string().trim().max(128).optional().nullable(),
  offerId: z.string().trim().max(128).optional().nullable(),
  productId: z.string().trim().max(128).optional().nullable(),
  storeId: z.string().trim().max(64).optional().nullable(),
  source: z.string().trim().max(64).optional().nullable()
});

export const qualityMonitoringExportQuerySchema = z.object({
  format: z.enum(['json', 'csv']).default('json'),
  intervalDays: z.coerce.number().int().min(1).max(365).default(30),
  storeId: z.string().trim().max(64).default('all'),
  source: z.string().trim().max(64).default('all'),
  anomalyType: qualityMonitoringAnomalyTypeFilterSchema.default('all'),
  severity: qualityMonitoringSeverityFilterSchema.default('all')
});

// =========================================================================
// FAZA 7: Security, Auth & Admin API Hardening Validation Schemas
// =========================================================================

export const safeIdentifierSchema = z
  .string()
  .trim()
  .min(1, 'Identificatorul este obligatoriu.')
  .max(128, 'Identificatorul depășește lungimea maximă.')
  .refine(val => !/[\r\n\0<>]/.test(val), {
    message: 'Identificatorul conține caractere nepermise.'
  });

export const authRegisterSchema = z.object({
  email: z.string().trim().toLowerCase().email('Adresa de email este invalidă.').max(160),
  password: z
    .string()
    .min(12, 'Parola trebuie să aibă cel puțin 12 caractere.')
    .max(200, 'Parola depășește lungimea maximă permisă.'),
  displayName: z.string().trim().min(1).max(120).optional()
});

export const authLoginSchema = z.object({
  email: z.string().trim().toLowerCase().email('Email sau parolă invalidă.').max(160),
  password: z.string().min(1, 'Email sau parolă invalidă.').max(200)
});

export const productErrorReportSchema = z.object({
  productId: z.string().trim().min(1, 'ID-ul produsului este obligatoriu.').max(64),
  productName: z.string().trim().min(1, 'Denumirea produsului este obligatorie.').max(200),
  storeId: z.string().trim().max(64).optional().nullable(),
  errorType: z.enum(['price_mismatch', 'wrong_product', 'wrong_category', 'expired_promo', 'other'], {
    message: 'Tipul erorii este invalid.'
  }),
  reportedPrice: z.coerce
    .number()
    .positive('Prețul raportat trebuie să fie > 0.')
    .max(100000)
    .optional()
    .nullable(),
  details: z
    .string()
    .trim()
    .min(3, 'Detaliile raportării sunt obligatorii.')
    .max(1000, 'Detaliile nu pot depăși 1000 de caractere.'),
  reporterEmail: z.string().trim().email('Adresa de email este invalidă.').max(160).optional().nullable()
});

export const indexingCollectNowSchema = z.object({
  retailerId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9_-]+$/i, 'Identificatorul retailerului este invalid.')
    .default('lidl')
});

export const indexingScheduleConfigSchema = z.object({
  targetHour: z.coerce.number().int().min(0, 'targetHour trebuie să fie între 0 și 23.').max(23).optional(),
  targetMinute: z.coerce.number().int().min(0, 'targetMinute trebuie să fie între 0 și 59.').max(59).optional(),
  timezone: z.string().trim().min(2).max(64).optional(),
  checkIntervalMs: z.coerce.number().int().min(1000).max(86_400_000).optional()
});

export const qualityAnomalyResolveSchema = z.object({
  resolution: z.enum(['resolved_approved', 'resolved_rejected'], {
    message: 'Rezoluție invalidă. Permis: resolved_approved sau resolved_rejected.'
  })
});

export const adminAuditLogCreateSchema = z.object({
  action: z.string().trim().min(1).max(120).default('admin_action'),
  targetType: z.string().trim().min(1).max(80).default('system'),
  targetId: z.string().trim().max(160).optional().nullable(),
  details: z.record(z.string(), z.any()).optional()
});

export const adminMatchCorrectionSchema = z.object({
  candidateId: z.string().trim().min(1, 'candidateId este obligatoriu.').max(120),
  correctedProductId: z.string().trim().min(1, 'correctedProductId este obligatoriu.').max(120),
  reason: z.string().trim().min(2, 'Motivul corectării este obligatoriu.').max(500)
});

export const adminScheduleCreateSchema = z.object({
  name: z.string().trim().min(2, 'Numele programării este obligatoriu.').max(160),
  retailerIds: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
  scheduledAt: z.string().trim().min(4, 'Data programată este obligatorie.').max(64),
  timezone: z.string().trim().min(2).max(64).default('Europe/Bucharest'),
  alertEmail: z.string().trim().email('Adresa de email de alertă este invalidă.').max(160).optional().nullable(),
  enabled: z.boolean().default(true),
  scheduleType: z.enum(['once', 'daily']).default('once')
});

export const adminScheduleUpdateSchema = z.object({
  name: z.string().trim().min(2).max(160).optional(),
  retailerIds: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  scheduledAt: z.string().trim().min(4).max(64).optional(),
  timezone: z.string().trim().min(2).max(64).optional(),
  alertEmail: z.string().trim().email().max(160).optional().nullable(),
  enabled: z.boolean().optional(),
  scheduleType: z.enum(['once', 'daily']).optional()
});

export const adminStagingBulkReviewSchema = z.object({
  offerIds: z
    .array(z.string().trim().min(1).max(128))
    .min(1, 'Selectați cel puțin o ofertă pentru procesare.')
    .max(1000, 'Nu se pot procesa mai mult de 1000 de oferte simultan.'),
  action: z.enum(['approve', 'reject'], {
    message: 'Acțiunea trebuie să fie "approve" sau "reject".'
  }),
  rejectionReason: z.string().trim().max(500).optional().nullable()
});

export const adminStagingSingleReviewSchema = z.object({
  action: z.enum(['approve', 'reject'], {
    message: 'Acțiune invalidă. Este necesar "approve" sau "reject".'
  }),
  matchedProductId: z.string().trim().max(120).optional().nullable(),
  rejectionReason: z.string().trim().max(500).optional().nullable()
});

export const adminProductsBulkDeleteSchema = z.object({
  ids: z
    .array(z.string().trim().min(1).max(128))
    .min(1, 'Lista de ID-uri de produse este obligatorie.')
    .max(500, 'Se pot șterge cel mult 500 de produse într-un lot.')
});

export const adminCatalogSourceStatusSchema = z.object({
  status: z.enum(['active', 'pending_authorization', 'disabled', 'error'])
});

export const adminCatalogSourceFormatSchema = z.enum([
  'html',
  'pdf',
  'api',
  'json',
  'csv',
  'xml',
  'xlsx',
  'image'
]);

export const adminCatalogSourceUpsertSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  retailerId: z.string().trim().min(1, 'Retailerul este obligatoriu.').max(64),
  retailerName: z.string().trim().max(160).optional(),
  name: z.string().trim().min(1, 'Numele sursei este obligatoriu.').max(255),
  catalogUrl: z.string().trim().min(1, 'Adresa URL a catalogului este obligatorie.').max(2048),
  format: adminCatalogSourceFormatSchema.default('html'),
  status: z.enum(['active', 'pending_authorization', 'disabled', 'error']).default('active'),
  updateFrequencyDays: z.coerce.number().int().min(1).max(365).default(7),
  authRequired: z.boolean().default(false),
  legalStatusNotice: z.string().trim().max(2000).optional()
});

export const adminCatalogDirectUploadSchema = z.object({
  retailerId: z.string().trim().min(1, 'Retailerul este obligatoriu.').max(64),
  sourceId: z.string().trim().max(64).optional(),
  fileName: z.string().trim().min(1, 'Numele fișierului este obligatoriu.').max(255),
  contentBase64: z.string().max(68_000_000).optional(),
  contentText: z.string().max(20_000_000).optional(),
  mimeType: z.string().trim().max(128).optional(),
  format: z.enum(['auto', 'html', 'pdf', 'api', 'json', 'csv', 'xml', 'xlsx', 'image']).default('auto'),
  title: z.string().trim().max(255).optional(),
  validFrom: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
  validUntil: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
  autoPublishValidated: z.boolean().default(false)
}).refine(data => Boolean(data.contentBase64 || data.contentText), {
  message: 'Conținutul fișierului (contentBase64 sau contentText) este obligatoriu.'
});

export const adminCatalogDirectUrlImportSchema = z.object({
  retailerId: z.string().trim().min(1, 'Retailerul este obligatoriu.').max(64),
  url: z.string().trim().min(1, 'URL-ul sursei este obligatoriu.').max(2048),
  format: z.enum(['auto', 'html', 'pdf', 'api', 'json', 'csv', 'xml']).default('auto'),
  title: z.string().trim().max(255).optional(),
  validFrom: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
  validUntil: z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),
  followLinks: z.boolean().default(true),
  autoPublishValidated: z.boolean().default(false)
});

export const adminUserRoleUpdateSchema = z.object({
  role: z.enum(['user', 'admin'], {
    message: 'Rolul trebuie să fie "user" sau "admin".'
  }),
  reason: z.string().trim().max(300).optional()
});

// =========================================================================
// User Loyalty Cards Wallet Validation
// =========================================================================

export const loyaltyBarcodeFormatSchema = z.enum(['EAN13', 'EAN8', 'CODE128', 'ITF']);

export const loyaltyCardInputSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[A-Za-z0-9_-]+$/, 'ID-ul cardului conține caractere invalide.')
      .optional(),
    retailerId: z
      .string()
      .trim()
      .min(1, 'Selectează supermarketul.')
      .max(60)
      .regex(/^[a-z0-9-]+$/i, 'Identificatorul supermarketului este invalid.'),
    retailerName: z.string().trim().min(1, 'Numele supermarketului este obligatoriu.').max(80),
    cardName: z.string().trim().min(1, 'Numele cardului este obligatoriu.').max(80),
    barcodeValue: z.string().trim().min(3, 'Codul de bare este prea scurt.').max(64),
    barcodeFormat: z.enum(['AUTO', 'EAN13', 'EAN8', 'CODE128', 'ITF']).default('AUTO'),
    notes: z.string().trim().max(120).optional().nullable()
  })
  .superRefine((val, ctx) => {
    const check = validateBarcodeInput(val.barcodeValue, val.barcodeFormat);
    if (!check.valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['barcodeValue'],
        message: check.error || 'Cod de bare invalid.'
      });
    }
  });

export const loyaltyCardsPutSchema = z.object({
  cards: z
    .array(loyaltyCardInputSchema)
    .max(30, 'Poți salva cel mult 30 de carduri de fidelitate în profil.')
});


