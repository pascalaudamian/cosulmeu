// tests/faza11-migrations-and-activation.test.ts
// FAZA 11 — Teste pentru migrările versionate, runner-ul automat de deploy,
// remedierea trigger-ului SECURITY INVOKER, persistența duală FAZA 5, RPC atomic ștergere produse și CI/CD.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

process.env.NODE_ENV = 'test';

import {
  acquireAdvisoryLock,
  CRITICAL_RLS_TABLES,
  loadMigrationsFromDisk,
  MIGRATION_ADVISORY_LOCK_ID,
  MIGRATION_MANIFEST,
  releaseAdvisoryLock,
  resolveSqlIncludes,
  runMigrations,
  stripTopLevelTransactionControls,
  verifyPostMigrationDatabaseState,
  verifySupabaseMigrationsSync,
  type MigrationClient
} from '../src/db/migrationRunner.ts';
import { DatabaseService } from '../src/db/index.ts';
import { PriceQualityMonitoringService } from '../src/services/PriceQualityMonitoringService.ts';

function createMockMigrationClient(options: {
  failOnSqlContaining?: string;
  tamperTriggerDisabled?: boolean;
  tamperProtectDefiner?: boolean;
  tamperMissingRlsTable?: string;
} = {}) {
  const executedSql: string[] = [];
  const appliedRows = new Map<
    string,
    {
      version: string;
      filename: string;
      description: string;
      checksum_sha256: string;
      status: 'applied' | 'failed';
      executed_at: string;
      duration_ms: number;
    }
  >();
  let pendingTxRows: typeof appliedRows | null = null;
  let lockCount = 0;

  const client: MigrationClient = {
    async query(sql: string, params?: unknown[]) {
      const trimmed = sql.trim();
      executedSql.push(trimmed);

      if (
        trimmed.startsWith(`SELECT pg_try_advisory_lock(${MIGRATION_ADVISORY_LOCK_ID})`) ||
        trimmed.startsWith(`SELECT pg_advisory_lock(${MIGRATION_ADVISORY_LOCK_ID})`)
      ) {
        lockCount++;
        return { rows: [{ acquired: true, pg_advisory_lock: '' }] };
      }
      if (trimmed.startsWith(`SELECT pg_advisory_unlock(${MIGRATION_ADVISORY_LOCK_ID})`)) {
        lockCount--;
        return { rows: [{ pg_advisory_unlock: true }] };
      }

      if (trimmed === 'BEGIN') {
        pendingTxRows = new Map(appliedRows);
        return { rows: [] };
      }
      if (trimmed === 'COMMIT') {
        if (pendingTxRows) {
          appliedRows.clear();
          for (const [k, v] of pendingTxRows.entries()) appliedRows.set(k, v);
          pendingTxRows = null;
        }
        return { rows: [] };
      }
      if (trimmed === 'ROLLBACK') {
        pendingTxRows = null;
        return { rows: [] };
      }

      if (trimmed.includes('CREATE TABLE IF NOT EXISTS public.schema_migrations')) {
        return { rows: [] };
      }

      if (trimmed.includes('FROM public.schema_migrations')) {
        return { rows: Array.from(appliedRows.values()) };
      }

      if (trimmed.includes('INSERT INTO public.schema_migrations')) {
        const [version, filename, description, checksum, durationMs] = (params || []) as [
          string,
          string,
          string,
          string,
          number
        ];
        const targetMap = pendingTxRows || appliedRows;
        targetMap.set(version, {
          version,
          filename,
          description,
          checksum_sha256: checksum,
          status: 'applied',
          executed_at: new Date().toISOString(),
          duration_ms: Number(durationMs || 1)
        });
        return { rows: [] };
      }

      if (options.failOnSqlContaining && trimmed.includes(options.failOnSqlContaining)) {
        throw new Error(`Simulated PostgreSQL migration failure on "${options.failOnSqlContaining}"`);
      }

      // Post-check queries
      if (trimmed.includes('c.relrowsecurity')) {
        return {
          rows: CRITICAL_RLS_TABLES.map(tbl => ({
            relname: tbl,
            relrowsecurity: options.tamperMissingRlsTable === tbl ? false : true
          }))
        };
      }
      if (trimmed.includes('has_append_only_trigger')) {
        return {
          rows: [{ has_append_only_trigger: !options.tamperTriggerDisabled }]
        };
      }
      if (trimmed.includes('FROM pg_proc p') && trimmed.includes('safe_delete_products')) {
        return {
          rows: [
            { proname: 'handle_new_user_profile', prosecdef: true, proconfig: ['search_path=public'] },
            {
              proname: 'protect_profile_role',
              prosecdef: Boolean(options.tamperProtectDefiner),
              proconfig: ['search_path=public']
            },
            { proname: 'safe_delete_products', prosecdef: true, proconfig: ['search_path=public'] }
          ]
        };
      }

      return { rows: [] };
    }
  };

  return {
    client,
    executedSql,
    appliedRows,
    getLockCount: () => lockCount
  };
}

describe('FAZA 11 – Migrări Versionate Automate, Security Closure & Activare V1', () => {
  const originalFetch = global.fetch;
  const prevEnv = {
    COSUL_MEU_ISOLATED_TEST: process.env.COSUL_MEU_ISOLATED_TEST,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY
  };

  afterEach(() => {
    global.fetch = originalFetch;
    PriceQualityMonitoringService.resetMemoryState();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete (process.env as any)[k];
      else (process.env as any)[k] = v;
    }
  });

  it('11.1–11.2 Manifest & disc: toate migrările SQL sunt versionate, ordonate, fără PROPOSED_* și cu \\i rezolvat sigur', () => {
    const { migrations, issues } = loadMigrationsFromDisk(process.cwd());
    assert.deepEqual(issues, [], `Manifestul nu trebuie să aibă erori: ${JSON.stringify(issues)}`);
    assert.equal(migrations.length, MIGRATION_MANIFEST.length);
    assert.ok(migrations.length >= 20, 'Trebuie să existe cel puțin 20 de migrări versionate (001..018)');

    // 001 rezolvă \i src/db/schema.sql
    const m001 = migrations.find(m => m.version === '001_initial_schema');
    assert.ok(m001);
    assert.ok(m001.resolvedSql.includes('CREATE TABLE IF NOT EXISTS price_observations'));
    assert.equal(m001.resolvedSql.includes('\\i src/db/schema.sql'), false);

    // Path traversal blocat
    assert.throws(
      () => resolveSqlIncludes('\\i ../../etc/passwd\n', process.cwd()),
      /iese din rădăcina proiectului/i
    );

    // Nicio migrare nepromovată PROPOSED_*.sql pe disc
    const diskSqlFiles = fs.readdirSync(path.resolve('src/db/migrations')).filter(f => f.endsWith('.sql'));
    assert.equal(
      diskSqlFiles.some(f => f.startsWith('PROPOSED_')),
      false,
      'Fișierele PROPOSED_* trebuie promovate în migrări versionate oficiale'
    );
  });

  it('11.3 Strip top-level BEGIN;/COMMIT; păstrează blocurile DO $$ ... BEGIN ... END $$; intacte', () => {
    const sample = `
      BEGIN;
      DO $$
      BEGIN
        IF TRUE THEN
          PERFORM 1;
        END IF;
      END $$;
      SELECT 'BEGIN; COMMIT;' AS txt;
      COMMIT;
    `;
    const stripped = stripTopLevelTransactionControls(sample);
    assert.ok(stripped.includes('DO $$\n      BEGIN'), 'BEGIN intern din DO $$ trebuie păstrat');
    assert.ok(stripped.includes("SELECT 'BEGIN; COMMIT;' AS txt;"), 'Textul din string literal trebuie păstrat');
    assert.equal(/\n\s*BEGIN;\s*\n/.test(stripped), false);
    assert.equal(/\n\s*COMMIT;\s*$/.test(stripped), false);
  });

  it('11.3 Runner migrări: aplică idempotent cu advisory lock, detectează checksum drift și oprește deploy-ul la eșec SQL', async () => {
    const mock = createMockMigrationClient();
    const summary1 = await runMigrations(mock.client, { logger: () => {} });
    assert.equal(summary1.appliedVersions.length, MIGRATION_MANIFEST.length);
    assert.equal(summary1.skippedVersions.length, 0);
    assert.equal(summary1.verifiedPostCheck, true);
    assert.equal(mock.getLockCount(), 0, 'Advisory lock trebuie eliberat în finally');

    // A doua rulare -> 0 aplicate, toate skipped
    const summary2 = await runMigrations(mock.client, { logger: () => {} });
    assert.equal(summary2.appliedVersions.length, 0);
    assert.equal(summary2.skippedVersions.length, MIGRATION_MANIFEST.length);

    // Checksum drift -> fail-closed
    const row014 = mock.appliedRows.get('014_faza4_price_alerts')!;
    row014.checksum_sha256 = '0'.repeat(64);
    await assert.rejects(
      () => runMigrations(mock.client, { logger: () => {} }),
      /Checksum mismatch/i
    );
    assert.equal(mock.getLockCount(), 0, 'Lock-ul trebuie eliberat chiar și la abort');

    // Rollback & abort când o migrare eșuează SQL
    const failingMock = createMockMigrationClient({
      failOnSqlContaining: 'CREATE TABLE IF NOT EXISTS public.price_alert_events'
    });
    await assert.rejects(
      () => runMigrations(failingMock.client, { logger: () => {} }),
      /a eșuat și a făcut ROLLBACK/i
    );
    assert.ok(failingMock.executedSql.includes('ROLLBACK'));
    assert.equal(failingMock.appliedRows.has('014_faza4_price_alerts'), false);
    assert.equal(failingMock.appliedRows.has('016_faza7_1_security_closure'), false);
    assert.equal(failingMock.getLockCount(), 0);
  });

  it('11.3 Post-check verifică RLS, trigger append-only și SECURITY INVOKER pe protect_profile_role()', async () => {
    const okMock = createMockMigrationClient();
    await verifyPostMigrationDatabaseState(okMock.client);

    const badRlsMock = createMockMigrationClient({ tamperMissingRlsTable: 'price_observations' });
    await assert.rejects(
      () => verifyPostMigrationDatabaseState(badRlsMock.client),
      /RLS lipsește sau este dezactivat.*price_observations/i
    );

    const badTriggerMock = createMockMigrationClient({ tamperTriggerDisabled: true });
    await assert.rejects(
      () => verifyPostMigrationDatabaseState(badTriggerMock.client),
      /trg_protect_price_observations/i
    );

    const badDefinerMock = createMockMigrationClient({ tamperProtectDefiner: true });
    await assert.rejects(
      () => verifyPostMigrationDatabaseState(badDefinerMock.client),
      /protect_profile_role.*SECURITY INVOKER/i
    );
  });

  it('11.2 Validare SQL 014, 015, 016, 018: reconciliere chei, eliminare bypass current_user și blocare PUBLIC/anon', () => {
    const sql014 = fs.readFileSync(path.resolve('src/db/migrations/014_faza4_price_alerts.sql'), 'utf8');
    assert.ok(sql014.includes('ALTER COLUMN dedupe_key SET NOT NULL'));
    assert.ok(sql014.includes('uq_user_price_alert_notification_dedupe'));
    assert.ok(sql014.includes('uq_user_price_alert_notif_idempotency'));
    assert.ok(sql014.includes('REVOKE ALL ON TABLE public.price_alert_events FROM PUBLIC, anon'));

    const sql015 = fs.readFileSync(path.resolve('src/db/migrations/015_faza5_price_quality_monitoring.sql'), 'utf8');
    assert.ok(sql015.includes('REVOKE ALL ON TABLE public.price_quality_monitoring_runs FROM PUBLIC, anon, authenticated'));
    assert.ok(sql015.includes('GRANT ALL ON TABLE public.price_quality_monitoring_runs TO service_role'));
    assert.ok(sql015.includes('REVOKE ALL ON TABLE public.price_quality_anomaly_investigations FROM PUBLIC, anon, authenticated'));

    const sql016 = fs.readFileSync(path.resolve('src/db/migrations/016_faza7_1_security_closure.sql'), 'utf8');
    assert.ok(sql016.includes('CREATE OR REPLACE FUNCTION public.protect_profile_role()'));
    assert.ok(sql016.includes('SECURITY INVOKER'), 'protect_profile_role NU trebuie să fie SECURITY DEFINER');
    assert.ok(sql016.includes("v_jwt_role NOT IN ('anon', 'authenticated')"));
    assert.ok(sql016.includes('FOR DELETE\n  TO service_role'));
    assert.ok(sql016.includes('REVOKE ALL ON TABLE public.profiles FROM PUBLIC, anon, authenticated'));
    assert.ok(sql016.includes('CREATE OR REPLACE FUNCTION public.safe_delete_products(p_product_ids TEXT[])'));
    assert.ok(sql016.includes('REVOKE ALL ON FUNCTION public.safe_delete_products(TEXT[]) FROM PUBLIC, anon, authenticated'));
    assert.ok(sql016.includes('GRANT EXECUTE ON FUNCTION public.safe_delete_products(TEXT[]) TO service_role'));
    assert.ok(sql016.includes('SELECT policyname FROM pg_policies'));

    const sql018 = fs.readFileSync(path.resolve('src/db/migrations/018_shadow_human_review.sql'), 'utf8');
    assert.ok(sql018.includes('ALTER TABLE public.shadow_match_reviews ENABLE ROW LEVEL SECURITY'));
    assert.ok(sql018.includes('REVOKE ALL ON TABLE public.shadow_match_reviews FROM PUBLIC, anon, authenticated'));
    assert.ok(sql018.includes('REVOKE ALL ON TABLE public.shadow_match_review_audit FROM PUBLIC, anon, authenticated'));
  });

  it('11.2/11.6 PriceQualityMonitoringService persistă și citește prin Supabase REST service_role când pg.Pool lipsește', async () => {
    delete process.env.COSUL_MEU_ISOLATED_TEST;
    process.env.SUPABASE_URL = 'https://faza11-test.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'faza11-service-role-secret';
    process.env.SUPABASE_ANON_KEY = 'faza11-anon-key';

    const storedRuns: any[] = [];
    const storedInvestigations: any[] = [];

    global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method || 'GET').toUpperCase();

      if (urlStr.includes('/rest/v1/price_quality_monitoring_runs')) {
        if (method === 'POST') {
          const row = JSON.parse(String(init?.body || '{}'));
          storedRuns.push(row);
          return new Response(JSON.stringify([row]), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify(storedRuns), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (urlStr.includes('/rest/v1/price_quality_anomaly_investigations')) {
        if (method === 'POST') {
          const row = JSON.parse(String(init?.body || '{}'));
          const idx = storedInvestigations.findIndex(r => r.anomaly_key === row.anomaly_key);
          if (idx >= 0) storedInvestigations[idx] = row;
          else storedInvestigations.push(row);
          return new Response(JSON.stringify([row]), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify(storedInvestigations), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (urlStr.includes('/rest/v1/admin_audit_logs')) {
        if (method === 'POST') {
          const row = JSON.parse(String(init?.body || '{}'));
          return new Response(JSON.stringify(row), { status: 201, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const runRes = await PriceQualityMonitoringService.executeMonitoringRun({
      intervalDays: 30,
      maxSampleLimit: 100,
      triggeredBy: 'qa-faza11@cosulmeu.ro'
    });
    assert.ok(runRes.run.id);
    assert.equal(storedRuns.length, 1, 'Rularea trebuie persistată în price_quality_monitoring_runs prin Supabase REST');

    await PriceQualityMonitoringService.recordInvestigation({
      anomalyId: 'anom-f11-1',
      investigationStatus: 'confirmed_anomaly',
      note: 'Verificat în FAZA 11 prin Supabase REST service_role.',
      investigatedBy: 'qa-faza11@cosulmeu.ro'
    });
    assert.equal(storedInvestigations.length, 1, 'Investigația trebuie persistată în tabelul dedicat 015');

    // Reset memory state and verify reload strictly from Supabase REST mock
    PriceQualityMonitoringService.resetMemoryState();
    const loadedRuns = await PriceQualityMonitoringService.loadMonitoringRuns(10);
    assert.equal(loadedRuns.length, 1);
    assert.equal(loadedRuns[0].id, runRes.run.id);

    const loadedInv = await PriceQualityMonitoringService.loadInvestigationsMap();
    assert.equal(loadedInv.get('anom-f11-1')?.investigationStatus, 'confirmed_anomaly');
  });

  it('11.6 DatabaseService.deleteProductsViaSupabase folosește prioritar RPC atomic safe_delete_products', async () => {
    let calledRpcName = '';
    const rpcClient = {
      async rpc(fnName: string, args: Record<string, unknown>) {
        calledRpcName = fnName;
        assert.deepEqual(args, { p_product_ids: ['prod-free', 'prod-protected'] });
        return {
          data: {
            deletedCount: 1,
            blockedCount: 1,
            blockedIds: ['prod-protected']
          },
          error: null
        };
      }
    };

    const res = await DatabaseService.deleteProductsViaSupabase(['prod-free', 'prod-protected'], rpcClient);
    assert.equal(calledRpcName, 'safe_delete_products');
    assert.equal(res.deletedCount, 1);
    assert.equal(res.blockedCount, 1);
    assert.deepEqual(res.blockedIds, ['prod-protected']);
    assert.equal(res.partialModification, false);
  });

  it('11.4 CI/CD workflow: integrează verificarea migrărilor, Supabase CLI, deploy staging/producție cu migrare înaintea codului și scan secrete bundle', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8'));
    assert.ok(pkg.scripts['db:migrate']);
    assert.ok(pkg.scripts['db:migrate:status']);
    assert.ok(pkg.scripts['db:migrate:verify']);
    assert.ok(pkg.scripts['db:supabase:sync']);
    assert.ok(pkg.scripts['db:supabase:verify']);
    assert.ok(pkg.scripts['db:supabase:migrate']);
    assert.ok(pkg.scripts['deploy:validate']);

    const ciYml = fs.readFileSync(path.resolve('.github/workflows/npm-publish-github-packages.yml'), 'utf8');
    assert.ok(ciYml.includes('bun run db:migrate:verify'));
    assert.ok(ciYml.includes('bun run db:supabase:verify'));
    assert.ok(ciYml.includes('bun run db:supabase:migrate'));
    assert.ok(ciYml.includes('bun run db:migrate'));
    assert.ok(ciYml.includes('bun run deploy:validate'));
    assert.ok(ciYml.includes('supabase/setup-cli@v3'));
    assert.ok(ciYml.includes('actions/checkout@v6'));
    assert.ok(ciYml.includes('actions/setup-node@v6'));
    assert.ok(ciYml.includes('concurrency:'));
    assert.ok(ciYml.includes('deploy-staging:'));
    assert.ok(ciYml.includes('deploy-production:'));
    assert.ok(ciYml.includes('environment: production'));
    assert.ok(ciYml.includes('SUPABASE_SERVICE_ROLE_KEY'));

    const supaWf = fs.readFileSync(path.resolve('.github/workflows/supabase-migrations.yml'), 'utf8');
    assert.ok(supaWf.includes('supabase/setup-cli@v3'));
    assert.ok(supaWf.includes('actions/checkout@v6'));
    assert.ok(supaWf.includes('actions/setup-node@v6'));
    assert.ok(supaWf.includes('bun run db:supabase:verify'));
    assert.ok(supaWf.includes('bun run db:supabase:migrate'));
    assert.ok(supaWf.includes('bun run deploy:validate'));
    assert.ok(supaWf.includes('concurrency:'));
    assert.ok(supaWf.includes('--dry-run'));
  });

  it('11.5 Supabase CLI migrations parity & advisory lock concurrency: paritate SHA-256, retry și timeout lock', async () => {
    assert.equal(fs.existsSync(path.resolve('supabase/config.toml')), true);

    const { migrations, issues } = verifySupabaseMigrationsSync(process.cwd());
    assert.deepEqual(issues, [], `Paritatea supabase/migrations trebuie să fie fără erori: ${JSON.stringify(issues)}`);
    assert.equal(migrations.length, MIGRATION_MANIFEST.length);

    // Fiecare fișier din supabase/migrations nu trebuie să conțină \i sau top-level BEGIN;/COMMIT;
    for (const mig of migrations) {
      const sql = fs.readFileSync(path.resolve('supabase/migrations', mig.supabaseFilename), 'utf8');
      assert.equal(/^\s*\\i(?:r)?\s+/m.test(sql), false, `${mig.supabaseFilename} nu trebuie să conțină \\i`);
      assert.equal(/^\s*(BEGIN|COMMIT)\s*;/m.test(sql), false, `${mig.supabaseFilename} nu trebuie să conțină top-level BEGIN;/COMMIT;`);
    }

    // Advisory lock retry când prima tentativă e blocată de alt proces CI
    let attempts = 0;
    let unlocked = false;
    const contendedClient: MigrationClient = {
      async query(sql: string) {
        if (sql.includes('pg_try_advisory_lock')) {
          attempts++;
          return { rows: [{ acquired: attempts >= 3 }] };
        }
        if (sql.includes('pg_advisory_unlock')) {
          unlocked = true;
          return { rows: [{ pg_advisory_unlock: true }] };
        }
        return { rows: [] };
      }
    };

    await acquireAdvisoryLock(contendedClient, { timeoutMs: 1000, pollIntervalMs: 5 });
    assert.equal(attempts, 3, 'Advisory lock trebuie să reîncerce până devine disponibil');
    await releaseAdvisoryLock(contendedClient);
    assert.equal(unlocked, true);

    // Timeout dacă lock-ul rămâne ocupat
    const alwaysBusyClient: MigrationClient = {
      async query(sql: string) {
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: false }] };
        return { rows: [] };
      }
    };
    await assert.rejects(
      () => acquireAdvisoryLock(alwaysBusyClient, { timeoutMs: 25, pollIntervalMs: 5 }),
      /Timeout.*advisory lock/i
    );
  });

  it('11.6 Vercel Env Bridge (ci-export-vercel-env): maschează secretele, filtrează allowlist și șterge fișierul temporar', async () => {
    const os = await import('node:os');
    const { exportPulledVercelEnv } = await import('../scripts/ci-export-vercel-env.ts');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosul-vercel-env-'));
    const envFile = path.join(tmpDir, '.env.preview.local');
    const githubEnvFile = path.join(tmpDir, 'github_env.txt');

    fs.writeFileSync(
      envFile,
      [
        'POSTGRES_URL_NON_POOLING="postgresql://postgres:super_secret_pw@db.example.supabase.co:5432/postgres"',
        'SUPABASE_SERVICE_ROLE_KEY="eyJ_service_role_secret_token"',
        'UNRELATED_SECRET_VAR="should_not_export"',
        'ADMIN_API_KEY="should_not_export_to_github_env"',
        'DATABASE_URL="postgresql://override_should_be_skipped@localhost:5432/db"'
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(githubEnvFile, '', 'utf8');

    const masked: string[] = [];
    try {
      const res = exportPulledVercelEnv({
        envFilePath: envFile,
        githubEnvPath: githubEnvFile,
        existingEnv: {
          DATABASE_URL: 'postgresql://explicit_github_secret@localhost:5432/db'
        },
        emitMask: v => masked.push(v),
        deleteAfter: true
      });

      assert.equal(fs.existsSync(envFile), false, 'Fișierul temporar .env descărcat din Vercel trebuie șters automat');
      assert.ok(res.exportedKeys.includes('POSTGRES_URL_NON_POOLING'));
      assert.ok(res.exportedKeys.includes('SUPABASE_SERVICE_ROLE_KEY'));
      assert.equal(res.exportedKeys.includes('DATABASE_URL'), false, 'Secretul explicit din GitHub nu trebuie suprascris');
      assert.equal(res.exportedKeys.includes('UNRELATED_SECRET_VAR'), false);
      assert.equal(res.exportedKeys.includes('ADMIN_API_KEY'), false);
      assert.ok(masked.some(m => m.includes('super_secret_pw')), 'Valorile sensibile trebuie mascate via ::add-mask::');

      const outEnv = fs.readFileSync(githubEnvFile, 'utf8');
      assert.ok(outEnv.includes('POSTGRES_URL_NON_POOLING<<'));
      assert.equal(outEnv.includes('UNRELATED_SECRET_VAR'), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const ciYml = fs.readFileSync(path.resolve('.github/workflows/npm-publish-github-packages.yml'), 'utf8');
    assert.ok(ciYml.includes('vercel@latest env pull'));
    assert.ok(ciYml.includes('scripts/ci-export-vercel-env.ts'));
  });
});
