// scripts/ci-export-vercel-env.ts
// Încarcă în siguranță variabilele descărcate din Vercel (`vercel env pull`) în GITHUB_ENV,
// maschează automat valorile sensibile cu `::add-mask::` și șterge fișierul temporar.

import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

export const ALLOWED_VERCEL_CI_KEYS: ReadonlySet<string> = new Set([
  'DIRECT_URL',
  'POSTGRES_URL_NON_POOLING',
  'SUPABASE_DB_URL',
  'DATABASE_URL',
  'POSTGRES_URL',
  'POSTGRES_PRISMA_URL',
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_ACCESS_TOKEN',
  'SUPABASE_PROJECT_REF',
  'SUPABASE_DB_PASSWORD',
  'APP_URL',
  'STAGING_HEALTH_URL',
  'PRODUCTION_HEALTH_URL'
]);

export function exportPulledVercelEnv(options: {
  envFilePath: string;
  githubEnvPath?: string;
  existingEnv?: Record<string, string | undefined>;
  emitMask?: (value: string) => void;
  deleteAfter?: boolean;
}): { exportedKeys: string[]; maskedCount: number } {
  const resolvedPath = path.resolve(options.envFilePath);
  if (!fs.existsSync(resolvedPath)) {
    return { exportedKeys: [], maskedCount: 0 };
  }

  const existingEnv = options.existingEnv ?? process.env;
  const emitMask =
    options.emitMask ??
    ((val: string) => {
      for (const line of val.split(/\r?\n/)) {
        if (line.trim().length >= 4) {
          console.log(`::add-mask::${line}`);
        }
      }
    });

  const exportedKeys: string[] = [];
  let maskedCount = 0;

  try {
    const raw = fs.readFileSync(resolvedPath, 'utf8');
    const parsed = dotenv.parse(raw);

    const linesToAppend: string[] = [];
    for (const [key, value] of Object.entries(parsed)) {
      if (!ALLOWED_VERCEL_CI_KEYS.has(key)) continue;
      if (!value || !value.trim()) continue;

      emitMask(value);
      maskedCount++;

      // Nu suprascriem o variabilă deja furnizată explicit din GitHub Secrets
      if (existingEnv[key] && String(existingEnv[key]).trim().length > 0) {
        continue;
      }

      const delimiter = `__COSUL_MEU_EOF_${key}_${process.pid}__`;
      linesToAppend.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
      exportedKeys.push(key);
    }

    if (options.githubEnvPath && linesToAppend.length > 0) {
      fs.appendFileSync(options.githubEnvPath, linesToAppend.join(''), 'utf8');
    }

    return { exportedKeys, maskedCount };
  } finally {
    if (options.deleteAfter !== false && fs.existsSync(resolvedPath)) {
      fs.unlinkSync(resolvedPath);
    }
  }
}

const isMainModule = Boolean(process.argv[1] && process.argv[1].endsWith('ci-export-vercel-env.ts'));
if (isMainModule) {
  const envFilePath = process.argv[2] || '.vercel/.env.ci.local';
  const res = exportPulledVercelEnv({
    envFilePath,
    githubEnvPath: process.env.GITHUB_ENV
  });
  console.log(
    `✅ [vercel-env] ${res.exportedKeys.length} variabile permise exportate către CI (${res.maskedCount} valori mascate, fișier temporar șters).`
  );
}
