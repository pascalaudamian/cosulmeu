// scripts/supabase-locked-migrate.ts
// Orchestrator sigur peste Supabase CLI pentru CI/CD (GitHub Actions):
//   1. Verifică paritatea SHA-256 dintre src/db/migrations și supabase/migrations (fail-closed)
//   2. Achiziționează PostgreSQL session advisory lock (pg_try_advisory_lock) împotriva execuțiilor concurente
//   3. Verifică checksum-urile SHA-256 în public.schema_migrations înainte de orice modificare
//   4. Execută `supabase db push` prin Supabase CLI (cu suport --db-url sau project link)
//   5. Reconciliază checksum-urile în public.schema_migrations și rulează verificările post-migrare RLS/trigger/RPC
//   6. Eliberează advisory lock garantat în bloc finally

import { spawnSync } from 'node:child_process';
import dotenv from 'dotenv';
import pg from 'pg';
import {
  acquireAdvisoryLock,
  ensureSchemaMigrationsTable,
  MIGRATION_ADVISORY_LOCK_ID,
  readAppliedMigrations,
  releaseAdvisoryLock,
  syncSupabaseMigrations,
  verifyPostMigrationDatabaseState,
  verifySupabaseMigrationsSync
} from '../src/db/migrationRunner.ts';

dotenv.config({ quiet: true });

const { Pool } = pg;

function resolveDatabaseConnectionString(): { connectionString: string; source: string } | null {
  const candidates: Array<{ key: string; val: string | undefined }> = [
    { key: 'DIRECT_URL', val: process.env.DIRECT_URL },
    { key: 'POSTGRES_URL_NON_POOLING', val: process.env.POSTGRES_URL_NON_POOLING },
    { key: 'SUPABASE_DB_URL', val: process.env.SUPABASE_DB_URL },
    { key: 'DATABASE_URL', val: process.env.DATABASE_URL },
    { key: 'POSTGRES_URL', val: process.env.POSTGRES_URL },
    { key: 'POSTGRES_PRISMA_URL', val: process.env.POSTGRES_PRISMA_URL }
  ];

  for (const c of candidates) {
    const raw = (c.val || '').trim();
    if (raw) {
      if (raw.includes(':6543')) {
        console.warn(
          `⚠️ [advisory-lock] ${c.key} indică portul 6543 (transaction pooler). Pentru pg_advisory_lock fiabil se recomandă DIRECT_URL / POSTGRES_URL_NON_POOLING (port 5432).`
        );
      }
      return { connectionString: raw, source: c.key };
    }
  }

  if (process.env.PGHOST && process.env.PGUSER && process.env.PGDATABASE) {
    const port = process.env.PGPORT || '5432';
    const pw = process.env.PGPASSWORD ? `:${encodeURIComponent(process.env.PGPASSWORD)}` : '';
    return {
      connectionString: `postgresql://${encodeURIComponent(process.env.PGUSER)}${pw}@${process.env.PGHOST}:${port}/${process.env.PGDATABASE}`,
      source: 'PGHOST/PGUSER/PGDATABASE'
    };
  }

  return null;
}

function createPgPool(connectionString: string): pg.Pool {
  const isLocal =
    connectionString.includes('localhost') ||
    connectionString.includes('127.0.0.1') ||
    connectionString.includes('sslmode=disable');

  const cleaned = connectionString
    .replace(/([?&])ssl(mode|cert|key|rootcert)=[^&]*/gi, '$1')
    .replace(/[?&]$/, '');

  return new Pool({
    connectionString: cleaned,
    ssl: isLocal ? false : { rejectUnauthorized: false },
    max: 2,
    connectionTimeoutMillis: 15_000,
    idleTimeoutMillis: 5_000
  });
}

function runSupabaseCli(args: string[], extraEnv: Record<string, string | undefined> = {}): void {
  const res = spawnSync('supabase', args, {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: {
      ...process.env,
      ...extraEnv
    }
  });

  if (res.error) {
    throw new Error(`Eroare la lansarea Supabase CLI (supabase ${args[0] || ''}): ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`Supabase CLI (supabase ${args[0] || ''}) a ieșit cu codul ${res.status}.`);
  }
}

function ensureSupabaseCliInstalled(): void {
  const res = spawnSync('supabase', ['--version'], {
    cwd: process.cwd(),
    encoding: 'utf8'
  });
  if (res.error || res.status !== 0) {
    throw new Error(
      'Supabase CLI (`supabase`) nu este disponibil în PATH. Instalați Supabase CLI sau folosiți `supabase/setup-cli@v1` în GitHub Actions.'
    );
  }
  console.log(`ℹ️ Supabase CLI detectat: ${(res.stdout || '').trim()}`);
}

async function main() {
  const command = (process.argv[2] || 'verify').toLowerCase();
  const isDryRun = process.argv.includes('--dry-run');
  const isLive = process.argv.includes('--live');
  const requireDb = process.argv.includes('--require-db');

  if (command === 'sync') {
    const res = syncSupabaseMigrations(process.cwd());
    console.log(
      `✅ [db:supabase:sync] ${res.migrations.length} migrări sincronizate în supabase/migrations/ (${res.writtenFiles.length} actualizate, ${res.removedFiles.length} eliminate).`
    );
    return;
  }

  // 1. Fail-closed static check: parity & SHA-256 între src/db/migrations și supabase/migrations
  const { migrations, issues } = verifySupabaseMigrationsSync(process.cwd());
  if (issues.length > 0) {
    console.error('❌ Verificarea migrărilor Supabase CLI a eșuat:');
    for (const issue of issues) {
      console.error(`  - [${issue.code}] ${issue.message}`);
    }
    process.exit(1);
  }

  if (command === 'verify' && !isLive) {
    console.log(
      `✅ [db:supabase:verify] Paritate SHA-256 validată static pentru ${migrations.length} migrări între src/db/migrations și supabase/migrations.`
    );
    return;
  }

  const conn = resolveDatabaseConnectionString();
  const accessToken = (process.env.SUPABASE_ACCESS_TOKEN || '').trim();
  const projectRef = (process.env.SUPABASE_PROJECT_REF || '').trim();
  const dbPassword = (process.env.SUPABASE_DB_PASSWORD || '').trim();

  if (!conn) {
    const msg =
      '⚠️ Nu există SUPABASE_DB_URL / DATABASE_URL / POSTGRES_URL configurat pentru conectarea PostgreSQL (advisory lock + checksum audit).';
    if (command === 'push' || requireDb || isLive) {
      console.error(`❌ ${msg}`);
      process.exit(1);
    }
    console.log(msg);
    return;
  }

  console.log(`ℹ️ Conectare PostgreSQL via ${conn.source} (credențiale mascate).`);
  const pool = createPgPool(conn.connectionString);
  const client = await pool.connect();

  let lockAcquired = false;
  const lockTimeoutMs = Number(process.env.MIGRATION_LOCK_TIMEOUT_MS || 120_000);

  try {
    console.log(
      `🔒 Achiziționare PostgreSQL advisory lock (${MIGRATION_ADVISORY_LOCK_ID}, timeout ${lockTimeoutMs}ms)...`
    );
    await acquireAdvisoryLock(client, {
      lockId: MIGRATION_ADVISORY_LOCK_ID,
      timeoutMs: Number.isFinite(lockTimeoutMs) && lockTimeoutMs > 0 ? lockTimeoutMs : 120_000
    });
    lockAcquired = true;
    console.log(`🔒 Advisory lock ${MIGRATION_ADVISORY_LOCK_ID} obținut.`);

    await ensureSchemaMigrationsTable(client);
    const appliedMap = await readAppliedMigrations(client);

    // 2. Checksum drift verification BEFORE invoking Supabase CLI
    const pendingMigrations = [];
    for (const mig of migrations) {
      const existing = appliedMap.get(mig.version);
      if (!existing) {
        pendingMigrations.push(mig);
        continue;
      }
      if (existing.status === 'failed') {
        throw new Error(
          `Migrarea ${mig.version} (${mig.filename}) are status 'failed' în public.schema_migrations. Remediați înainte de deploy!`
        );
      }
      if (existing.checksum_sha256 !== mig.checksumSha256) {
        throw new Error(
          `Checksum mismatch pe migrarea aplicată ${mig.version} (${mig.supabaseFilename}): DB=${existing.checksum_sha256}, disc=${mig.checksumSha256}. Deploy oprit!`
        );
      }
    }

    if (command === 'verify') {
      if (pendingMigrations.length > 0) {
        throw new Error(
          `Există ${pendingMigrations.length} migrări neaplicate în DB: ${pendingMigrations.map(m => m.version).join(', ')}`
        );
      }
      await verifyPostMigrationDatabaseState(client);
      console.log(
        `✅ [db:supabase:verify --live] Toate cele ${migrations.length} migrări sunt aplicate cu checksum SHA-256 valid și stare RLS/trigger conformă.`
      );
      return;
    }

    if (command !== 'push') {
      console.error(`Comandă necunoscută: ${command}. Folosește: sync | verify | push`);
      process.exit(1);
    }

    ensureSupabaseCliInstalled();

    const useLinkedMode = Boolean(accessToken && projectRef && dbPassword);
    if (useLinkedMode) {
      console.log(`ℹ️ Mod Supabase CLI: project link (${projectRef}).`);
      runSupabaseCli(['link', '--project-ref', projectRef], {
        SUPABASE_ACCESS_TOKEN: accessToken,
        SUPABASE_DB_PASSWORD: dbPassword
      });

      console.log('ℹ️ Listare status migrări Supabase CLI (--linked)...');
      runSupabaseCli(['migration', 'list', '--linked'], {
        SUPABASE_ACCESS_TOKEN: accessToken,
        SUPABASE_DB_PASSWORD: dbPassword
      });

      const pushArgs = ['db', 'push', '--linked', '--include-all', '--yes'];
      if (isDryRun) {
        pushArgs.push('--dry-run');
        console.log('🧪 Rulare Supabase CLI în mod DRY-RUN...');
      } else {
        console.log('🚀 Aplicare migrări via Supabase CLI (supabase db push --linked)...');
      }
      runSupabaseCli(pushArgs, {
        SUPABASE_ACCESS_TOKEN: accessToken,
        SUPABASE_DB_PASSWORD: dbPassword
      });
    } else {
      console.log('ℹ️ Mod Supabase CLI: --db-url direct (credențiale mascate).');
      console.log('ℹ️ Listare status migrări Supabase CLI (--db-url)...');
      runSupabaseCli(['migration', 'list', '--db-url', conn.connectionString]);

      const pushArgs = ['db', 'push', '--db-url', conn.connectionString, '--include-all', '--yes'];
      if (isDryRun) {
        pushArgs.push('--dry-run');
        console.log('🧪 Rulare Supabase CLI în mod DRY-RUN...');
      } else {
        console.log('🚀 Aplicare migrări via Supabase CLI (supabase db push --db-url)...');
      }
      runSupabaseCli(pushArgs);
    }

    if (isDryRun) {
      console.log('✅ [db:supabase:migrate --dry-run] Dry-run finalizat fără erori.');
      return;
    }

    // 3. Reconciliem checksum-urile SHA-256 în public.schema_migrations pentru noile migrări aplicate de Supabase CLI
    const supabaseAppliedRes = await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'supabase_migrations' AND table_name = 'schema_migrations'
       ) AS has_supa_table`
    );
    let supaVersions = new Set<string>();
    if (supabaseAppliedRes.rows?.[0]?.has_supa_table) {
      const rowsRes = await client.query(`SELECT version FROM supabase_migrations.schema_migrations`);
      supaVersions = new Set((rowsRes.rows || []).map((r: any) => String(r.version)));
    }

    let recordedCount = 0;
    for (const mig of pendingMigrations) {
      if (supaVersions.size > 0 && !supaVersions.has(mig.supabaseVersion)) {
        throw new Error(
          `Migrarea ${mig.supabaseFilename} (versiune ${mig.supabaseVersion}) nu apare în supabase_migrations.schema_migrations după supabase db push!`
        );
      }
      await client.query(
        `INSERT INTO public.schema_migrations (version, filename, description, checksum_sha256, status, executed_at, duration_ms)
         VALUES ($1, $2, $3, $4, 'applied', NOW(), 0)
         ON CONFLICT (version) DO UPDATE
           SET checksum_sha256 = EXCLUDED.checksum_sha256,
               status = 'applied'`,
        [mig.version, mig.filename, mig.description, mig.checksumSha256]
      );
      recordedCount++;
    }

    // 4. Validare post-migrare obligatorie în DB
    await verifyPostMigrationDatabaseState(client);
    console.log(
      `✅ [db:supabase:migrate] Finalizat cu succes: ${recordedCount} migrări noi reconciliate cu checksum SHA-256, RLS/trigger/RPC validate.`
    );
  } finally {
    if (lockAcquired) {
      await releaseAdvisoryLock(client, MIGRATION_ADVISORY_LOCK_ID);
      console.log(`🔓 Advisory lock ${MIGRATION_ADVISORY_LOCK_ID} eliberat.`);
    }
    client.release();
    await pool.end();
  }
}

main().catch(err => {
  console.error('❌ Eroare orchestrare migrări Supabase CLI:', err?.message || err);
  process.exit(1);
});
