// src/db/migrationRunner.ts
// Mecanism automat, idempotent și determinist de migrare versionată PostgreSQL / Supabase
// cu checksum SHA-256, advisory lock, execuție tranzacțională și verificări post-migrare.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface MigrationManifestEntry {
  version: string;
  supabaseVersion: string;
  filename: string;
  description: string;
  critical?: boolean;
}

export interface LoadedMigration extends MigrationManifestEntry {
  filePath: string;
  supabaseFilename: string;
  rawSql: string;
  resolvedSql: string;
  executableSql: string;
  checksumSha256: string;
  executableChecksumSha256: string;
}

export interface AppliedMigrationRow {
  version: string;
  filename: string;
  description: string;
  checksum_sha256: string;
  status: 'applied' | 'failed';
  executed_at: string;
  duration_ms: number;
}

export interface MigrationRunSummary {
  appliedVersions: string[];
  skippedVersions: string[];
  totalDiscovered: number;
  verifiedPostCheck: boolean;
}

export interface MigrationVerificationIssue {
  code: string;
  message: string;
  file?: string;
}

export interface MigrationClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

// Lock ID numeric determinist pentru Coșul Meu DB Migrations
export const MIGRATION_ADVISORY_LOCK_ID = 804110291;

export const MIGRATION_MANIFEST: ReadonlyArray<MigrationManifestEntry> = [
  { version: '001_initial_schema', supabaseVersion: '20261028000100', filename: '001_initial_schema.sql', description: 'Schema inițială Coșul Meu + trigger append-only price_observations', critical: true },
  { version: '002_indexing_engine', supabaseVersion: '20261028000200', filename: '002_indexing_engine.sql', description: 'Motor hibrid de indexare, colectori, lock-uri și protecție append-only' },
  { version: '003a_auth_users_sessions', supabaseVersion: '20261028000301', filename: '003_auth_users_sessions.sql', description: 'Autentificare internă app_users și app_sessions' },
  { version: '003b_scraping_and_discovery', supabaseVersion: '20261028000302', filename: '003_scraping_and_discovery.sql', description: 'Tabele scraping retaileri, promoții, potriviri și discovery bonuri' },
  { version: '004_price_quality_and_freshness', supabaseVersion: '20261028000400', filename: '004_price_quality_and_freshness.sql', description: 'Calitate și prospețime oferte, anomalii, coadă reverificare, rapoarte zilnice' },
  { version: '005_admin_audit_and_operational_dashboard', supabaseVersion: '20261028000500', filename: '005_admin_audit_and_operational_dashboard.sql', description: 'Jurnal admin_audit_logs și indexuri dashboard operațional' },
  { version: '006_audit_logs_rls_security', supabaseVersion: '20261028000600', filename: '006_audit_logs_rls_security.sql', description: 'Activare RLS și protecție append-only pe admin_audit_logs' },
  { version: '007_scheduler_compatibility_and_audit', supabaseVersion: '20261028000700', filename: '007_scheduler_compatibility_and_audit.sql', description: 'Compatibilitate scheduler catalog_publish_schedules și RLS admin' },
  { version: '008_canonical_product_identity_and_history', supabaseVersion: '20261028000800', filename: '008_canonical_product_identity_and_history.sql', description: 'Identitate canonică canonical_product_id și unicitate produse' },
  { version: '009_price_validation_and_audit', supabaseVersion: '20261028000900', filename: '009_price_validation_and_audit.sql', description: 'Validare preț/cantitate, anomalii oferte și coloane audit staging' },
  { version: '010_receipt_scanner_v2', supabaseVersion: '20261028001000', filename: '010_receipt_scanner_v2.sql', description: 'Receipt Scanner 2.0, observații personale, bucket privat și save_receipt_v2' },
  { version: '011_gdpr_and_cookie_consent', supabaseVersion: '20261028001100', filename: '011_gdpr_and_cookie_consent.sql', description: 'GDPR, consimțăminte imutabile cookie/comunicări și solicitări' },
  { version: '012a_repair_profile_gdpr_columns', supabaseVersion: '20261028001201', filename: '012_repair_profile_gdpr_columns.sql', description: 'Reparare coloane GDPR pe profiles și user_preferences' },
  { version: '012b_v1_alerts_and_quality', supabaseVersion: '20261028001202', filename: '012_v1_alerts_and_quality.sql', description: 'Alerte preț V1, notificări in-app și dedupe_key', critical: true },
  { version: '013_v2_personal_assistant', supabaseVersion: '20261028001300', filename: '013_v2_personal_assistant.sql', description: 'Buget personal, liste partajate și sugestii coduri de bare' },
  { version: '014_faza4_price_alerts', supabaseVersion: '20261028001400', filename: '014_faza4_price_alerts.sql', description: 'FAZA 4: Alerte extinse, idempotency_key + dedupe_key, price_alert_events & RLS', critical: true },
  { version: '015_faza5_price_quality_monitoring', supabaseVersion: '20261028001500', filename: '015_faza5_price_quality_monitoring.sql', description: 'FAZA 5: Rulări monitorizare calitate și investigații anomalii cu RLS admin', critical: true },
  { version: '016_faza7_1_security_closure', supabaseVersion: '20261028001600', filename: '016_faza7_1_security_closure.sql', description: 'FAZA 7.1/11: Închidere RLS 26+ tabele, SECURITY INVOKER protect_profile_role, grants & RPC atomic ștergere produse', critical: true },
  { version: '017_shadow_match_candidates', supabaseVersion: '20261028001700', filename: '017_shadow_match_candidates.sql', description: 'Shadow matching dovezi extinse pe product_match_candidates' },
  { version: '018_shadow_human_review', supabaseVersion: '20261028001800', filename: '018_shadow_human_review.sql', description: 'Shadow human review & audit trail cu RLS server-only', critical: true }
];

export const CRITICAL_RLS_TABLES: ReadonlyArray<string> = [
  'profiles',
  'app_users',
  'app_sessions',
  'receipt_products',
  'stores',
  'products',
  'product_offers',
  'price_observations',
  'promotions',
  'price_alerts',
  'price_alert_notifications',
  'price_alert_events',
  'price_quality_monitoring_runs',
  'price_quality_anomaly_investigations',
  'shadow_match_reviews',
  'shadow_match_review_audit'
];

export function normalizeLineEndings(sql: string): string {
  return sql.replace(/\r\n/g, '\n');
}

export function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(normalizeLineEndings(content), 'utf8').digest('hex');
}

export function getSupabaseMigrationFilename(entry: Pick<MigrationManifestEntry, 'supabaseVersion' | 'version'>): string {
  return `${entry.supabaseVersion}_${entry.version}.sql`;
}

/**
 * Rezolvă sigur meta-comanda psql `\i <cale_relativa>` exclusiv în interiorul rootDir,
 * prevenind path traversal și ciclurile recursive.
 */
export function resolveSqlIncludes(
  sql: string,
  rootDir: string,
  seenFiles = new Set<string>(),
  currentFile = '<root>'
): string {
  const resolvedRoot = path.resolve(rootDir);
  const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  const lines = normalizeLineEndings(sql).split('\n');
  const out: string[] = [];

  for (const line of lines) {
    const match = line.match(/^\s*\\i(?:r)?\s+(['"]?)([^'"\s]+)\1\s*;?\s*$/);
    if (!match) {
      out.push(line);
      continue;
    }

    const includeTarget = match[2];
    const resolvedTarget = path.resolve(resolvedRoot, includeTarget);
    if (!resolvedTarget.startsWith(rootPrefix)) {
      throw new Error(`Securitate migrare: \\i "${includeTarget}" din ${currentFile} iese din rădăcina proiectului.`);
    }
    if (!fs.existsSync(resolvedTarget)) {
      throw new Error(`Migrare invalidă: fișierul inclus "${includeTarget}" din ${currentFile} nu există.`);
    }
    if (seenFiles.has(resolvedTarget)) {
      throw new Error(`Migrare invalidă: includere circulară detectată pentru "${includeTarget}".`);
    }

    const nextSeen = new Set(seenFiles);
    nextSeen.add(resolvedTarget);
    const includedContent = fs.readFileSync(resolvedTarget, 'utf8');
    out.push(`-- [resolved include: ${includeTarget}]`);
    out.push(resolveSqlIncludes(includedContent, resolvedRoot, nextSeen, includeTarget));
  }

  return out.join('\n');
}

/**
 * Elimină instrucțiunile standalone `BEGIN;` / `COMMIT;` de la nivel top-level
 * (exclusiv în afara blocurilor $$...$$, string-urilor și comentariilor),
 * astfel încât runner-ul să controleze atomic tranzacția per migrare împreună cu `schema_migrations`.
 */
export function stripTopLevelTransactionControls(sql: string): string {
  const src = normalizeLineEndings(sql);
  let i = 0;
  let dollarTag: string | null = null;
  let inSingleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;

  const isWordChar = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
  let out = '';

  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1] || '';

    if (inLineComment) {
      out += ch;
      if (ch === '\n') inLineComment = false;
      i++;
      continue;
    }

    if (inBlockComment) {
      out += ch;
      if (ch === '*' && next === '/') {
        out += '/';
        i += 2;
        inBlockComment = false;
        continue;
      }
      i++;
      continue;
    }

    if (dollarTag !== null) {
      if (src.startsWith(dollarTag, i)) {
        out += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      out += ch;
      i++;
      continue;
    }

    if (inSingleQuote) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += "'";
        i += 2;
        continue;
      }
      if (ch === "'") inSingleQuote = false;
      i++;
      continue;
    }

    // Outside quotes & comments:
    if (ch === '-' && next === '-') {
      inLineComment = true;
      out += '--';
      i += 2;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      out += '/*';
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '$') {
      const m = src.slice(i).match(/^\$[A-Za-z_0-9]*\$/);
      if (m) {
        dollarTag = m[0];
        out += dollarTag;
        i += dollarTag.length;
        continue;
      }
    }

    const prevCh = i > 0 ? src[i - 1] : '\n';
    if (!isWordChar(prevCh)) {
      const rest = src.slice(i);
      const txMatch = rest.match(/^(BEGIN(?:\s+(?:WORK|TRANSACTION))?|COMMIT(?:\s+(?:WORK|TRANSACTION))?)\s*;/i);
      if (txMatch) {
        out += `-- [runner-managed tx: ${txMatch[1]}]`;
        i += txMatch[0].length;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out.trim();
}

export function loadMigrationsFromDisk(rootDir = process.cwd()): {
  migrations: LoadedMigration[];
  issues: MigrationVerificationIssue[];
} {
  const resolvedRoot = path.resolve(rootDir);
  const migrationsDir = path.join(resolvedRoot, 'src', 'db', 'migrations');
  const issues: MigrationVerificationIssue[] = [];
  const migrations: LoadedMigration[] = [];

  if (!fs.existsSync(migrationsDir)) {
    issues.push({
      code: 'MISSING_DIR',
      message: `Directorul de migrări nu există: ${migrationsDir}`
    });
    return { migrations, issues };
  }

  const seenVersions = new Set<string>();
  const seenFiles = new Set<string>();

  for (const entry of MIGRATION_MANIFEST) {
    if (seenVersions.has(entry.version)) {
      issues.push({
        code: 'DUPLICATE_VERSION',
        message: `Versiune duplicată în manifest: ${entry.version}`,
        file: entry.filename
      });
      continue;
    }
    if (seenFiles.has(entry.filename)) {
      issues.push({
        code: 'DUPLICATE_FILE',
        message: `Fișier duplicat în manifest: ${entry.filename}`,
        file: entry.filename
      });
      continue;
    }
    seenVersions.add(entry.version);
    seenFiles.add(entry.filename);

    const filePath = path.join(migrationsDir, entry.filename);
    if (!fs.existsSync(filePath)) {
      issues.push({
        code: 'MISSING_FILE',
        message: `Fișierul de migrare lipsește de pe disc: ${entry.filename}`,
        file: entry.filename
      });
      continue;
    }

    const rawSql = fs.readFileSync(filePath, 'utf8');
    try {
      const resolvedSql = resolveSqlIncludes(rawSql, resolvedRoot, new Set([filePath]), entry.filename);
      const executableSql = stripTopLevelTransactionControls(resolvedSql);
      if (!executableSql.trim()) {
        issues.push({
          code: 'EMPTY_SQL',
          message: `Migrarea ${entry.filename} nu conține instrucțiuni SQL executabile.`,
          file: entry.filename
        });
        continue;
      }
      migrations.push({
        ...entry,
        filePath,
        supabaseFilename: getSupabaseMigrationFilename(entry),
        rawSql,
        resolvedSql,
        executableSql,
        checksumSha256: sha256Hex(resolvedSql),
        executableChecksumSha256: sha256Hex(`${executableSql}\n`)
      });
    } catch (err: any) {
      issues.push({
        code: 'SQL_RESOLUTION_ERROR',
        message: err?.message || `Eroare la rezolvarea ${entry.filename}`,
        file: entry.filename
      });
    }
  }

  const diskEntries = fs.readdirSync(migrationsDir);
  for (const fname of diskEntries) {
    if (!fname.endsWith('.sql')) continue;
    if (fname.endsWith('.down.sql')) continue;
    if (fname.startsWith('PROPOSED_')) {
      issues.push({
        code: 'UNVERSIONED_PROPOSED_SQL',
        message: `Există fișier SQL neversionat PROPOSED_* în directorul de migrări: ${fname}`,
        file: fname
      });
      continue;
    }
    if (!seenFiles.has(fname)) {
      issues.push({
        code: 'UNTRACKED_SQL_FILE',
        message: `Fișier SQL neînregistrat în MIGRATION_MANIFEST: ${fname}`,
        file: fname
      });
    }
  }

  return { migrations, issues };
}

export function syncSupabaseMigrations(rootDir = process.cwd()): {
  writtenFiles: string[];
  removedFiles: string[];
  migrations: LoadedMigration[];
} {
  const resolvedRoot = path.resolve(rootDir);
  const { migrations, issues } = loadMigrationsFromDisk(resolvedRoot);
  if (issues.length > 0) {
    const details = issues.map(i => `[${i.code}] ${i.message}`).join('; ');
    throw new Error(`Sincronizarea supabase/migrations a eșuat: ${details}`);
  }

  const supabaseDir = path.join(resolvedRoot, 'supabase', 'migrations');
  fs.mkdirSync(supabaseDir, { recursive: true });

  const expectedNames = new Set(migrations.map(m => m.supabaseFilename));
  const writtenFiles: string[] = [];
  const removedFiles: string[] = [];

  for (const existing of fs.readdirSync(supabaseDir)) {
    if (existing.endsWith('.sql') && !expectedNames.has(existing)) {
      fs.unlinkSync(path.join(supabaseDir, existing));
      removedFiles.push(existing);
    }
  }

  for (const mig of migrations) {
    const targetPath = path.join(supabaseDir, mig.supabaseFilename);
    const content = `${normalizeLineEndings(mig.executableSql)}\n`;
    const current = fs.existsSync(targetPath) ? normalizeLineEndings(fs.readFileSync(targetPath, 'utf8')) : null;
    if (current !== content) {
      fs.writeFileSync(targetPath, content, 'utf8');
      writtenFiles.push(mig.supabaseFilename);
    }
  }

  return { writtenFiles, removedFiles, migrations };
}

export function verifySupabaseMigrationsSync(rootDir = process.cwd()): {
  migrations: LoadedMigration[];
  issues: MigrationVerificationIssue[];
} {
  const resolvedRoot = path.resolve(rootDir);
  const { migrations, issues: baseIssues } = loadMigrationsFromDisk(resolvedRoot);
  const issues: MigrationVerificationIssue[] = [...baseIssues];
  const supabaseDir = path.join(resolvedRoot, 'supabase', 'migrations');

  if (!fs.existsSync(supabaseDir)) {
    issues.push({
      code: 'MISSING_SUPABASE_DIR',
      message: `Directorul supabase/migrations nu există (${supabaseDir}). Rulați: bun run db:supabase:sync`
    });
    return { migrations, issues };
  }

  const expectedMap = new Map<string, LoadedMigration>();
  let prevTs = '';
  for (const mig of migrations) {
    if (!/^\d{14}$/.test(mig.supabaseVersion)) {
      issues.push({
        code: 'INVALID_SUPABASE_VERSION',
        message: `Versiune Supabase CLI invalidă (${mig.supabaseVersion}) pentru ${mig.version}`,
        file: mig.supabaseFilename
      });
    } else if (prevTs && mig.supabaseVersion <= prevTs) {
      issues.push({
        code: 'NON_MONOTONIC_SUPABASE_VERSION',
        message: `Ordine cronologică invalidă Supabase CLI: ${mig.supabaseVersion} <= ${prevTs}`,
        file: mig.supabaseFilename
      });
    }
    prevTs = mig.supabaseVersion;
    expectedMap.set(mig.supabaseFilename, mig);

    const filePath = path.join(supabaseDir, mig.supabaseFilename);
    if (!fs.existsSync(filePath)) {
      issues.push({
        code: 'MISSING_SUPABASE_MIGRATION',
        message: `Lipsește migrarea Supabase CLI ${mig.supabaseFilename}. Rulați: bun run db:supabase:sync`,
        file: mig.supabaseFilename
      });
      continue;
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const actualChecksum = sha256Hex(raw);
    if (actualChecksum !== mig.executableChecksumSha256) {
      issues.push({
        code: 'SUPABASE_CHECKSUM_MISMATCH',
        message: `Checksum drift între src/db/migrations/${mig.filename} și supabase/migrations/${mig.supabaseFilename} (așteptat ${mig.executableChecksumSha256}, găsit ${actualChecksum}).`,
        file: mig.supabaseFilename
      });
    }
  }

  for (const fname of fs.readdirSync(supabaseDir)) {
    if (!fname.endsWith('.sql')) continue;
    if (!expectedMap.has(fname)) {
      issues.push({
        code: 'UNTRACKED_SUPABASE_MIGRATION',
        message: `Fișier neînregistrat în supabase/migrations: ${fname}`,
        file: fname
      });
    }
  }

  return { migrations, issues };
}

export async function acquireAdvisoryLock(
  client: MigrationClient,
  options: {
    lockId?: number;
    timeoutMs?: number;
    pollIntervalMs?: number;
  } = {}
): Promise<void> {
  const lockId = options.lockId ?? MIGRATION_ADVISORY_LOCK_ID;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const pollIntervalMs = options.pollIntervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    // Suportă atât pg_try_advisory_lock cât și fallback pentru mock-uri care implementează doar pg_advisory_lock
    try {
      const res = await client.query(`SELECT pg_try_advisory_lock(${lockId}) AS acquired`);
      const row = res.rows?.[0];
      if (!row || row.acquired === undefined) {
        await client.query(`SELECT pg_advisory_lock(${lockId})`);
        return;
      }
      if (Boolean(row.acquired)) {
        return;
      }
    } catch (err: any) {
      if (String(err?.message || '').includes('pg_try_advisory_lock')) {
        await client.query(`SELECT pg_advisory_lock(${lockId})`);
        return;
      }
      throw err;
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Timeout (${timeoutMs}ms) la obținerea PostgreSQL advisory lock (${lockId}). O altă rulare de migrare este în desfășurare.`
      );
    }

    await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }
}

export async function releaseAdvisoryLock(
  client: MigrationClient,
  lockId = MIGRATION_ADVISORY_LOCK_ID
): Promise<void> {
  try {
    await client.query(`SELECT pg_advisory_unlock(${lockId})`);
  } catch {
    // ignore unlock failure during connection teardown
  }
}

export async function ensureSchemaMigrationsTable(client: MigrationClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      version VARCHAR(64) PRIMARY KEY,
      filename VARCHAR(255) NOT NULL UNIQUE,
      description TEXT NOT NULL,
      checksum_sha256 CHAR(64) NOT NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'failed')),
      executed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      duration_ms INTEGER NOT NULL DEFAULT 0
    );
  `);
}

export async function readAppliedMigrations(client: MigrationClient): Promise<Map<string, AppliedMigrationRow>> {
  const res = await client.query(
    `SELECT version, filename, description, checksum_sha256, status, executed_at, duration_ms
     FROM public.schema_migrations
     ORDER BY version ASC`
  );
  const map = new Map<string, AppliedMigrationRow>();
  for (const row of res.rows || []) {
    map.set(String(row.version), {
      version: String(row.version),
      filename: String(row.filename),
      description: String(row.description || ''),
      checksum_sha256: String(row.checksum_sha256 || '').trim(),
      status: row.status === 'failed' ? 'failed' : 'applied',
      executed_at: row.executed_at ? new Date(row.executed_at).toISOString() : '',
      duration_ms: Number(row.duration_ms || 0)
    });
  }
  return map;
}

export async function verifyPostMigrationDatabaseState(client: MigrationClient): Promise<void> {
  const rlsRes = await client.query(
    `SELECT c.relname, c.relrowsecurity
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND c.relname = ANY($1)`,
    [Array.from(CRITICAL_RLS_TABLES)]
  );

  const rlsByTable = new Map<string, boolean>();
  for (const row of rlsRes.rows || []) {
    rlsByTable.set(String(row.relname), Boolean(row.relrowsecurity));
  }

  const missingOrDisabledRls: string[] = [];
  for (const tbl of CRITICAL_RLS_TABLES) {
    if (rlsByTable.get(tbl) !== true) {
      missingOrDisabledRls.push(tbl);
    }
  }
  if (missingOrDisabledRls.length > 0) {
    throw new Error(
      `Verificare post-migrare eșuată: RLS lipsește sau este dezactivat pe tabelele: ${missingOrDisabledRls.join(', ')}`
    );
  }

  const triggerRes = await client.query(
    `SELECT EXISTS (
       SELECT 1
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relname = 'price_observations'
         AND t.tgname = 'trg_protect_price_observations'
         AND t.tgenabled <> 'D'
     ) AS has_append_only_trigger`
  );
  if (!triggerRes.rows?.[0]?.has_append_only_trigger) {
    throw new Error(
      'Verificare post-migrare eșuată: trigger-ul append-only trg_protect_price_observations lipsește sau este dezactivat.'
    );
  }

  const funcRes = await client.query(
    `SELECT p.proname, p.prosecdef, p.proconfig
     FROM pg_proc p
     JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public'
       AND p.proname IN ('handle_new_user_profile', 'protect_profile_role', 'safe_delete_products')`
  );
  const funcMap = new Map<string, { prosecdef: boolean; proconfig: string[] | null }>();
  for (const row of funcRes.rows || []) {
    funcMap.set(String(row.proname), {
      prosecdef: Boolean(row.prosecdef),
      proconfig: Array.isArray(row.proconfig) ? row.proconfig.map(String) : null
    });
  }

  const handleFn = funcMap.get('handle_new_user_profile');
  const protectFn = funcMap.get('protect_profile_role');
  const deleteRpc = funcMap.get('safe_delete_products');

  if (!handleFn || !handleFn.prosecdef || !(handleFn.proconfig || []).includes('search_path=public')) {
    throw new Error('Verificare post-migrare eșuată: handle_new_user_profile trebuie să aibă SECURITY DEFINER + search_path=public.');
  }
  if (!protectFn || protectFn.prosecdef || !(protectFn.proconfig || []).includes('search_path=public')) {
    throw new Error('Verificare post-migrare eșuată: protect_profile_role trebuie să aibă SECURITY INVOKER + search_path=public.');
  }
  if (!deleteRpc || !deleteRpc.prosecdef || !(deleteRpc.proconfig || []).includes('search_path=public')) {
    throw new Error('Verificare post-migrare eșuată: funcția RPC safe_delete_products lipsește sau nu este securizată.');
  }
}

export async function runMigrations(
  client: MigrationClient,
  options: {
    rootDir?: string;
    skipPostCheck?: boolean;
    logger?: (msg: string) => void;
  } = {}
): Promise<MigrationRunSummary> {
  const log = options.logger || ((msg: string) => console.log(msg));
  const { migrations, issues } = loadMigrationsFromDisk(options.rootDir || process.cwd());
  if (issues.length > 0) {
    const details = issues.map(i => `[${i.code}] ${i.message}`).join('; ');
    throw new Error(`Validarea manifestului de migrări a eșuat: ${details}`);
  }

  let lockAcquired = false;
  try {
    await acquireAdvisoryLock(client);
    lockAcquired = true;

    await ensureSchemaMigrationsTable(client);
    const appliedMap = await readAppliedMigrations(client);

    // Fail-closed: verificăm integritatea tuturor migrărilor deja înregistrate înainte de orice execuție
    for (const mig of migrations) {
      const existing = appliedMap.get(mig.version);
      if (!existing) continue;
      if (existing.status === 'failed') {
        throw new Error(
          `Migrarea ${mig.version} (${mig.filename}) este marcată cu status 'failed' în schema_migrations. Remediați înainte de re-rulare.`
        );
      }
      if (existing.checksum_sha256 !== mig.checksumSha256) {
        throw new Error(
          `Checksum mismatch pe migrarea deja aplicată ${mig.version} (${mig.filename}): DB=${existing.checksum_sha256}, disc=${mig.checksumSha256}. Deploy oprit!`
        );
      }
    }

    const appliedVersions: string[] = [];
    const skippedVersions: string[] = [];

    for (const mig of migrations) {
      if (appliedMap.has(mig.version)) {
        skippedVersions.push(mig.version);
        continue;
      }

      const startedAt = Date.now();
      log(`[db:migrate] Aplicare ${mig.version} (${mig.filename})...`);
      await client.query('BEGIN');
      try {
        await client.query(mig.executableSql);
        const durationMs = Math.max(1, Date.now() - startedAt);
        await client.query(
          `INSERT INTO public.schema_migrations (version, filename, description, checksum_sha256, status, executed_at, duration_ms)
           VALUES ($1, $2, $3, $4, 'applied', NOW(), $5)`,
          [mig.version, mig.filename, mig.description, mig.checksumSha256, durationMs]
        );
        await client.query('COMMIT');
        appliedVersions.push(mig.version);
        log(`[db:migrate] ✅ ${mig.version} aplicată cu succes (${durationMs}ms).`);
      } catch (err: any) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // ignore rollback secondary failure
        }
        throw new Error(
          `Migrarea ${mig.version} (${mig.filename}) a eșuat și a făcut ROLLBACK: ${err?.message || String(err)}`
        );
      }
    }

    if (!options.skipPostCheck) {
      await verifyPostMigrationDatabaseState(client);
    }

    return {
      appliedVersions,
      skippedVersions,
      totalDiscovered: migrations.length,
      verifiedPostCheck: !options.skipPostCheck
    };
  } finally {
    if (lockAcquired) {
      await releaseAdvisoryLock(client);
    }
  }
}
