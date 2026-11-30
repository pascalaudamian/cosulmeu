// scripts/post-deploy-validate.ts
// Validări automate post-deploy după aplicarea migrărilor Supabase și deploy-ul aplicației:
//   1. HTTP smoke checks pe aplicația deployată (/api/health, /api/catalog/stores, fail-closed /api/admin/price-audit, CSP/nosniff headers)
//   2. Verificare live PostgreSQL (opțional fără --require-db, obligatoriu cu --require-db):
//      - Toate migrările din manifest au checksum SHA-256 valid în public.schema_migrations
//      - RLS activ pe cele 16 tabele critice
//      - Trigger append-only trg_protect_price_observations activ
//      - protect_profile_role() este SECURITY INVOKER + safe_delete_products() există

import dotenv from 'dotenv';
import pg from 'pg';
import {
  ensureSchemaMigrationsTable,
  loadMigrationsFromDisk,
  readAppliedMigrations,
  verifyPostMigrationDatabaseState,
  verifySupabaseMigrationsSync
} from '../src/db/migrationRunner.ts';

dotenv.config({ quiet: true });

const { Pool } = pg;

function resolveTargetBaseUrl(): string | null {
  const urlFlagIdx = process.argv.indexOf('--url');
  const cliUrl = urlFlagIdx >= 0 ? process.argv[urlFlagIdx + 1] : '';
  const raw = (
    cliUrl ||
    process.env.DEPLOY_URL ||
    process.env.PRODUCTION_HEALTH_URL ||
    process.env.STAGING_HEALTH_URL ||
    ''
  ).trim();
  if (!raw) return null;

  try {
    const parsed = new URL(raw);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function resolveDatabaseConnectionString(): string | null {
  const candidates = [
    process.env.DIRECT_URL,
    process.env.POSTGRES_URL_NON_POOLING,
    process.env.SUPABASE_DB_URL,
    process.env.DATABASE_URL,
    process.env.POSTGRES_URL,
    process.env.POSTGRES_PRISMA_URL
  ];
  for (const val of candidates) {
    if (val && val.trim()) return val.trim();
  }
  return null;
}

async function fetchWithRetry(url: string, attempts = 5, delayMs = 2000): Promise<Response> {
  let lastErr: unknown;
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetch(url, { redirect: 'follow' });
      if (res.status < 500 || i === attempts) {
        return res;
      }
      lastErr = new Error(`HTTP ${res.status} pentru ${url}`);
    } catch (err) {
      lastErr = err;
    }
    if (i < attempts) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function validateHttpDeployment(baseUrl: string): Promise<void> {
  console.log(`🌐 Validare HTTP post-deploy pe ${baseUrl}...`);

  // 1. /api/health -> 200 + status === 'ok'
  const healthRes = await fetchWithRetry(`${baseUrl}/api/health`);
  if (healthRes.status !== 200) {
    throw new Error(`/api/health a returnat HTTP ${healthRes.status} (așteptat 200).`);
  }
  const healthJson: any = await healthRes.json();
  if (healthJson?.status !== 'ok') {
    throw new Error(`/api/health a returnat payload invalid: ${JSON.stringify(healthJson)}`);
  }
  console.log('  ✅ /api/health -> HTTP 200 (status=ok)');

  // 2. /api/catalog/stores -> 200 JSON valid
  const storesRes = await fetchWithRetry(`${baseUrl}/api/catalog/stores`);
  if (storesRes.status !== 200) {
    throw new Error(`/api/catalog/stores a returnat HTTP ${storesRes.status} (așteptat 200).`);
  }
  const storesJson: any = await storesRes.json();
  if (!storesJson?.success || !Array.isArray(storesJson?.stores)) {
    throw new Error('/api/catalog/stores nu a returnat structura așteptată (success=true, stores=[]).');
  }
  console.log(`  ✅ /api/catalog/stores -> HTTP 200 (${storesJson.stores.length} magazine)`);

  // 3. Endpoint administrativ fără autentificare -> OBLIGATORIU 401 sau 403 (fail-closed)
  const adminRes = await fetchWithRetry(`${baseUrl}/api/admin/price-audit`, 2, 500);
  if (adminRes.status !== 401 && adminRes.status !== 403) {
    throw new Error(
      `SECURITATE EȘUATĂ: /api/admin/price-audit fără token a returnat HTTP ${adminRes.status} (trebuia 401/403)!`
    );
  }
  console.log(`  ✅ /api/admin/price-audit fără auth -> blocat (HTTP ${adminRes.status})`);

  // 4. Pagină principală SPA + headere securitate esențiale
  const rootRes = await fetchWithRetry(`${baseUrl}/`, 3, 1000);
  if (rootRes.status !== 200) {
    throw new Error(`Ruta principală / a returnat HTTP ${rootRes.status}.`);
  }
  const nosniff = rootRes.headers.get('x-content-type-options');
  const csp = rootRes.headers.get('content-security-policy');
  if (nosniff !== 'nosniff') {
    throw new Error(`Header lipsă sau invalid pe /: X-Content-Type-Options="${nosniff}"`);
  }
  if (!csp || !csp.includes("default-src 'self'")) {
    throw new Error('Header Content-Security-Policy lipsă sau incomplet pe /.');
  }
  console.log('  ✅ Ruta SPA / + headere securitate (X-Content-Type-Options, CSP) -> OK');
}

async function validateLiveDatabase(connStr: string): Promise<void> {
  console.log('🗄️ Validare post-deploy PostgreSQL / Supabase (checksums, RLS, trigger, RPC)...');
  const { migrations, issues } = verifySupabaseMigrationsSync(process.cwd());
  if (issues.length > 0) {
    throw new Error(`Manifest/Supabase parity invalid: ${issues.map(i => i.message).join('; ')}`);
  }

  const isLocal =
    connStr.includes('localhost') || connStr.includes('127.0.0.1') || connStr.includes('sslmode=disable');
  const cleaned = connStr.replace(/([?&])ssl(mode|cert|key|rootcert)=[^&]*/gi, '$1').replace(/[?&]$/, '');

  const pool = new Pool({
    connectionString: cleaned,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 2,
    connectionTimeoutMillis: 15_000
  });
  const client = await pool.connect();

  try {
    await ensureSchemaMigrationsTable(client);
    const appliedMap = await readAppliedMigrations(client);

    for (const mig of migrations) {
      const row = appliedMap.get(mig.version);
      if (!row || row.status !== 'applied') {
        throw new Error(`Migrarea ${mig.version} (${mig.supabaseFilename}) nu este marcată 'applied' în DB.`);
      }
      if (row.checksum_sha256 !== mig.checksumSha256) {
        throw new Error(`Checksum mismatch post-deploy pentru ${mig.version}!`);
      }
    }

    await verifyPostMigrationDatabaseState(client);
    console.log(
      `  ✅ DB validat: ${migrations.length}/${migrations.length} migrări cu SHA-256 verificat, RLS activ, trigger append-only & funcții securizate OK.`
    );
  } finally {
    client.release();
    await pool.end();
  }
}

async function main() {
  const requireHttp = process.argv.includes('--require-http');
  const requireDb = process.argv.includes('--require-db');

  // Static sanity check first
  const { issues } = loadMigrationsFromDisk(process.cwd());
  if (issues.length > 0) {
    throw new Error(`Manifest migrări invalid: ${issues.map(i => i.message).join('; ')}`);
  }

  const baseUrl = resolveTargetBaseUrl();
  if (baseUrl) {
    await validateHttpDeployment(baseUrl);
  } else if (requireHttp) {
    throw new Error('Lipsește URL-ul de deploy (--url / DEPLOY_URL / PRODUCTION_HEALTH_URL) pentru validarea HTTP.');
  } else {
    console.log('ℹ️ [deploy:validate] Niciun URL HTTP configurat; pasul HTTP smoke check omis.');
  }

  const connStr = resolveDatabaseConnectionString();
  if (connStr) {
    await validateLiveDatabase(connStr);
  } else if (requireDb) {
    throw new Error('Lipsește DATABASE_URL / SUPABASE_DB_URL pentru validarea PostgreSQL post-deploy.');
  } else {
    console.log('ℹ️ [deploy:validate] Niciun DB URL configurat; pasul DB post-deploy omis.');
  }

  console.log('✅ [deploy:validate] Validarea post-deploy s-a încheiat cu succes.');
}

main().catch(err => {
  console.error('❌ Validarea post-deploy a eșuat:', err?.message || err);
  process.exit(1);
});
