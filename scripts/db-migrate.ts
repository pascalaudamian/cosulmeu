// scripts/db-migrate.ts
// CLI pentru migrări automate versionate PostgreSQL / Supabase:
//   bun run db:migrate         -> aplică toate migrările neexecutate atomic și rulează verificările post-migrare
//   bun run db:migrate:status  -> afișează starea migrărilor din DB vs manifest
//   bun run db:migrate:verify  -> validează manifestul, checksum-urile și integritatea fișierelor SQL (și opțional DB live)

import dotenv from 'dotenv';
import pg from 'pg';
import {
  ensureSchemaMigrationsTable,
  loadMigrationsFromDisk,
  readAppliedMigrations,
  runMigrations,
  verifyPostMigrationDatabaseState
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

async function main() {
  const command = (process.argv[2] || 'verify').toLowerCase();
  const requireDb = process.argv.includes('--require-db');

  // 1. Întotdeauna verificăm integritatea statică a manifestului de pe disc
  const { migrations, issues } = loadMigrationsFromDisk(process.cwd());
  if (issues.length > 0) {
    console.error('❌ Verificarea manifestului de migrări a eșuat:');
    for (const issue of issues) {
      console.error(`  - [${issue.code}] ${issue.message}`);
    }
    process.exit(1);
  }

  if (command === 'verify' && !process.argv.includes('--live')) {
    const conn = resolveDatabaseConnectionString();
    if (!conn) {
      console.log(
        `✅ [db:migrate:verify] Manifest valid: ${migrations.length} migrări versionate verificate static (fără conexiune DB activă în acest mediu).`
      );
      process.exit(0);
    }
  }

  const conn = resolveDatabaseConnectionString();
  if (!conn) {
    const msg =
      '⚠️ Nu există DATABASE_URL / SUPABASE_DB_URL / POSTGRES_URL configurat pentru conectarea la PostgreSQL.';
    if (command === 'apply' || requireDb) {
      console.error(`❌ ${msg}`);
      process.exit(1);
    }
    console.log(msg);
    process.exit(0);
  }

  console.log(`ℹ️ Conectare PostgreSQL via ${conn.source} (credențiale mascate).`);
  const pool = createPgPool(conn.connectionString);
  const client = await pool.connect();

  try {
    if (command === 'apply') {
      const summary = await runMigrations(client, { rootDir: process.cwd() });
      console.log(
        `✅ [db:migrate] Finalizat: ${summary.appliedVersions.length} aplicate acum, ${summary.skippedVersions.length} deja aplicate (total manifest: ${summary.totalDiscovered}), post-check RLS/trigger OK.`
      );
      return;
    }

    if (command === 'status') {
      await ensureSchemaMigrationsTable(client);
      const appliedMap = await readAppliedMigrations(client);
      let pendingCount = 0;
      let mismatchCount = 0;
      for (const mig of migrations) {
        const row = appliedMap.get(mig.version);
        if (!row) {
          pendingCount++;
          console.log(`  [PENDING] ${mig.version} -> ${mig.filename}`);
        } else if (row.status === 'failed') {
          mismatchCount++;
          console.log(`  [FAILED]  ${mig.version} -> ${mig.filename}`);
        } else if (row.checksum_sha256 !== mig.checksumSha256) {
          mismatchCount++;
          console.log(`  [DRIFT!]  ${mig.version} -> ${mig.filename} (checksum modificat)`);
        } else {
          console.log(`  [APPLIED] ${mig.version} -> ${mig.filename} (${row.duration_ms}ms)`);
        }
      }
      console.log(
        `Sumar: ${appliedMap.size} în DB, ${pendingCount} pending, ${mismatchCount} erori/drift.`
      );
      if (mismatchCount > 0) process.exit(1);
      return;
    }

    if (command === 'verify') {
      await ensureSchemaMigrationsTable(client);
      const appliedMap = await readAppliedMigrations(client);
      const pending: string[] = [];
      for (const mig of migrations) {
        const row = appliedMap.get(mig.version);
        if (!row) {
          pending.push(mig.version);
        } else if (row.status === 'failed' || row.checksum_sha256 !== mig.checksumSha256) {
          throw new Error(`Checksum mismatch sau status failed pentru ${mig.version}`);
        }
      }
      if (pending.length > 0) {
        throw new Error(`Există ${pending.length} migrări neaplicate în DB: ${pending.join(', ')}`);
      }
      await verifyPostMigrationDatabaseState(client);
      console.log(
        `✅ [db:migrate:verify] Toate cele ${migrations.length} migrări sunt aplicate, checksum-urile corespund și verificările RLS/trigger au trecut.`
      );
      return;
    }

    console.error(`Comandă necunoscută: ${command}. Folosește: apply | status | verify`);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch(err => {
  console.error('❌ Eroare migrare DB:', err?.message || err);
  process.exit(1);
});
