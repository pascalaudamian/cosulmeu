-- ============================================================================
-- MIGRARE 016: FAZA 7.1 & 11 — SECURITY CLOSURE AUDIT, RLS & GRANTS HARDENING
-- ============================================================================
-- Obiective:
--   1. Verificări pre-migrare (precondiții și audit de stare fără mutații).
--   2. Eliminarea escaladării admin din handle_new_user_profile() și remedierea
--      protect_profile_role() ca SECURITY INVOKER + SET search_path = public
--      (reparând bypass-ul prin current_user sub SECURITY DEFINER).
--   3. Întărirea politicilor pe public.profiles (eliminare dinamică a oricărei
--      politici permissive vechi; DELETE permis exclusiv service_role).
--   4. Activarea RLS strictă (zero acces PUBLIC/anon/authenticated, exclusiv service_role)
--      pe app_users, app_sessions, receipt_products și tabelele operaționale/admin.
--   5. Activarea RLS pe tabelele catalogului cu citire publică justificată
--      EXCLUSIV pe stores, products și product_offers (verificate și neanomalii),
--      blocând orice scriere (INSERT/UPDATE/DELETE) din PUBLIC/anon/authenticated.
--   6. Securizarea view-ului public.retailers (security_invoker = true) + grants.
--   7. Funcție tranzacțională atomică public.safe_delete_products(TEXT[]) exclusiv service_role.
--   8. Verificări post-migrare (assert RLS, politici, triggeri și append-only).
-- ============================================================================

-- [runner-managed tx: BEGIN]

-- ============================================================================
-- PAS 1: VERIFICĂRI PRE-MIGRARE (READ-ONLY DIAGNOSTICS)
-- ============================================================================
DO $$
DECLARE
  v_missing_rls_count INTEGER := 0;
  v_admin_count INTEGER := 0;
BEGIN
  IF to_regclass('public.profiles') IS NULL THEN
    RAISE EXCEPTION 'Pre-check eșuat: tabela public.profiles nu există.';
  END IF;

  SELECT count(*) INTO v_admin_count
  FROM public.profiles
  WHERE role = 'admin';

  SELECT count(*) INTO v_missing_rls_count
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname IN (
      'app_users', 'app_sessions', 'receipt_products',
      'stores', 'products', 'product_offers', 'price_observations', 'promotions',
      'data_sources', 'product_match_candidates', 'source_sync_runs',
      'retailer_collectors', 'indexing_locks', 'retailer_products',
      'product_matches', 'indexing_jobs', 'indexing_runs',
      'quality_anomalies', 'quality_recollection_queue', 'daily_quality_reports',
      'catalog_sources', 'catalog_documents', 'catalog_import_runs',
      'catalog_extracted_offers', 'catalog_import_errors'
    )
    AND c.relrowsecurity = false;

  RAISE NOTICE '[PRE-CHECK] Profiluri admin existente: %, Tabele țintă fără RLS activ: %', v_admin_count, v_missing_rls_count;
END $$;

-- ============================================================================
-- PAS 2: SECURIZAREA TRIGGERELOR ȘI POLITICILOR PENTRU PROFILES / ADMIN
-- IMPORTANT: protect_profile_role() rulează ca SECURITY INVOKER + SET search_path = public
-- astfel încât current_user reflectă rolul real al apelantului (anon/authenticated vs service_role),
-- eliminând bypass-ul prin care SECURITY DEFINER făcea current_user să fie mereu 'postgres'.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.protect_profile_role()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_jwt_role TEXT := COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    NULLIF(auth.jwt() ->> 'role', ''),
    ''
  );
  is_privileged boolean := (
    (
      current_user IN ('service_role', 'postgres', 'supabase_admin')
      AND v_jwt_role NOT IN ('anon', 'authenticated')
    )
    OR v_jwt_role = 'service_role'
  );
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT is_privileged THEN
      NEW.role := 'user';
    END IF;
  ELSIF TG_OP = 'UPDATE' THEN
    IF NEW.role IS DISTINCT FROM OLD.role AND NOT is_privileged THEN
      RAISE EXCEPTION 'Modificarea rolului de profil din client este strict interzisă.' USING ERRCODE = '42501';
    END IF;
  END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_profile_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.protect_profile_role() TO authenticated, service_role;

DROP TRIGGER IF EXISTS trg_protect_profile_role ON public.profiles;
CREATE TRIGGER trg_protect_profile_role
BEFORE INSERT OR UPDATE ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.protect_profile_role();

CREATE OR REPLACE FUNCTION public.handle_new_user_profile()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  initial_role VARCHAR(16) := 'user';
  initial_username TEXT;
  marketing_opt_in BOOLEAN := COALESCE((new.raw_user_meta_data ->> 'marketing_consent')::boolean, FALSE);
BEGIN
  -- Rolul inițial este ÎNTOTDEAUNA 'user'. Nicio cheie din raw_user_meta_data sau email nu acordă 'admin'.
  initial_username := COALESCE(
    new.raw_user_meta_data ->> 'username',
    split_part(new.email, '@', 1) || '_' || substr(md5(random()::text), 1, 4)
  );

  INSERT INTO public.profiles (
    id, first_name, last_name, display_name, username, avatar_url,
    role, phone, phone_number, city, preferred_language, preferences
  ) VALUES (
    new.id,
    new.raw_user_meta_data ->> 'first_name',
    new.raw_user_meta_data ->> 'last_name',
    COALESCE(new.raw_user_meta_data ->> 'display_name', new.raw_user_meta_data ->> 'name', split_part(new.email, '@', 1)),
    initial_username,
    new.raw_user_meta_data ->> 'avatar_url',
    initial_role,
    new.raw_user_meta_data ->> 'phone',
    COALESCE(new.raw_user_meta_data ->> 'phone_number', new.raw_user_meta_data ->> 'phone'),
    COALESCE(new.raw_user_meta_data ->> 'city', 'București'),
    COALESCE(new.raw_user_meta_data ->> 'preferred_language', 'ro'),
    '{}'::jsonb
  ) ON CONFLICT (id) DO UPDATE SET
    display_name = COALESCE(EXCLUDED.display_name, profiles.display_name),
    first_name = COALESCE(profiles.first_name, EXCLUDED.first_name),
    last_name = COALESCE(profiles.last_name, EXCLUDED.last_name),
    username = COALESCE(profiles.username, EXCLUDED.username),
    role = profiles.role,
    updated_at = NOW();

  INSERT INTO public.user_preferences (
    user_id, language, notifications_enabled, price_alerts_enabled,
    optional_notifications_enabled, marketing_consent, marketing_consent_updated_at
  ) VALUES (
    new.id,
    COALESCE(new.raw_user_meta_data ->> 'preferred_language', 'ro'),
    FALSE, FALSE, FALSE,
    marketing_opt_in,
    CASE WHEN marketing_opt_in THEN NOW() ELSE NULL END
  ) ON CONFLICT (user_id) DO NOTHING;

  RETURN new;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_user_profile() FROM PUBLIC, anon, authenticated;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

-- Curățare dinamică a tuturor politicilor vechi/permissive de pe public.profiles
DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'profiles'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.profiles', pol.policyname);
  END LOOP;
END $$;

CREATE POLICY profiles_select_policy ON public.profiles
  FOR SELECT
  TO authenticated, service_role
  USING (auth.uid() = id OR auth.role() = 'service_role');

CREATE POLICY profiles_insert_policy ON public.profiles
  FOR INSERT
  TO authenticated, service_role
  WITH CHECK (
    (auth.uid() = id AND COALESCE(role, 'user') = 'user')
    OR auth.role() = 'service_role'
  );

CREATE POLICY profiles_update_policy ON public.profiles
  FOR UPDATE
  TO authenticated, service_role
  USING (auth.uid() = id OR auth.role() = 'service_role')
  WITH CHECK (auth.uid() = id OR auth.role() = 'service_role');

CREATE POLICY profiles_delete_policy ON public.profiles
  FOR DELETE
  TO service_role
  USING (true);

REVOKE ALL ON TABLE public.profiles FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.profiles TO authenticated;
GRANT ALL ON TABLE public.profiles TO service_role;

-- ============================================================================
-- PAS 3: IZOLARE STRICTĂ AUTENTIFICARE INTERNĂ & BONURI SCRAPING
-- (Fără politici PUBLIC/anon/authenticated; acces permis exclusiv service_role / PG owner)
-- ============================================================================
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['app_users', 'app_sessions', 'receipt_products']
  LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      FOR pol IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = tbl
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, tbl);
      END LOOP;
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        tbl || '_service_role_all',
        tbl
      );
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', tbl);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', tbl);
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', tbl);
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- PAS 4: CATALOG PUBLIC — CITIRE PUBLICĂ NUMAI UNDE ESTE JUSTIFICATĂ REAL
-- (`stores`, `products`, `product_offers` verificate; ZERO scriere PUBLIC/anon/authenticated)
-- ============================================================================
DO $$
DECLARE
  pol RECORD;
BEGIN
  IF to_regclass('public.stores') IS NOT NULL THEN
    ALTER TABLE public.stores ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'stores' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.stores', pol.policyname);
    END LOOP;
    CREATE POLICY stores_public_read ON public.stores
      FOR SELECT TO anon, authenticated USING (true);
    CREATE POLICY stores_service_role_all ON public.stores
      FOR ALL TO service_role USING (true) WITH CHECK (true);
    REVOKE ALL ON TABLE public.stores FROM PUBLIC;
    REVOKE INSERT, UPDATE, DELETE ON TABLE public.stores FROM anon, authenticated;
    GRANT SELECT ON TABLE public.stores TO anon, authenticated;
    GRANT ALL ON TABLE public.stores TO service_role;
  END IF;

  IF to_regclass('public.products') IS NOT NULL THEN
    ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'products' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.products', pol.policyname);
    END LOOP;
    CREATE POLICY products_public_read ON public.products
      FOR SELECT TO anon, authenticated USING (true);
    CREATE POLICY products_service_role_all ON public.products
      FOR ALL TO service_role USING (true) WITH CHECK (true);
    REVOKE ALL ON TABLE public.products FROM PUBLIC;
    REVOKE INSERT, UPDATE, DELETE ON TABLE public.products FROM anon, authenticated;
    GRANT SELECT ON TABLE public.products TO anon, authenticated;
    GRANT ALL ON TABLE public.products TO service_role;
  END IF;

  IF to_regclass('public.product_offers') IS NOT NULL THEN
    ALTER TABLE public.product_offers ENABLE ROW LEVEL SECURITY;
    FOR pol IN SELECT policyname FROM pg_policies WHERE schemaname = 'public' AND tablename = 'product_offers' LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.product_offers', pol.policyname);
    END LOOP;
    CREATE POLICY product_offers_public_read ON public.product_offers
      FOR SELECT TO anon, authenticated
      USING (verification_status = 'verified' AND is_flagged_anomaly = false);
    CREATE POLICY product_offers_service_role_all ON public.product_offers
      FOR ALL TO service_role USING (true) WITH CHECK (true);
    REVOKE ALL ON TABLE public.product_offers FROM PUBLIC;
    REVOKE INSERT, UPDATE, DELETE ON TABLE public.product_offers FROM anon, authenticated;
    GRANT SELECT ON TABLE public.product_offers TO anon, authenticated;
    GRANT ALL ON TABLE public.product_offers TO service_role;
  END IF;
END $$;

-- View-ul public.retailers respectă RLS-ul tabelei stores (PostgreSQL 15+) și are privilegii stricte
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_views WHERE schemaname = 'public' AND viewname = 'retailers'
  ) THEN
    EXECUTE 'ALTER VIEW public.retailers SET (security_invoker = true)';
    EXECUTE 'REVOKE ALL ON public.retailers FROM PUBLIC, anon, authenticated';
    EXECUTE 'GRANT SELECT ON public.retailers TO anon, authenticated';
    EXECUTE 'GRANT ALL ON public.retailers TO service_role';
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    RAISE NOTICE 'View public.retailers security_invoker skip: %', SQLERRM;
END $$;

-- ============================================================================
-- PAS 5: IZOLAREA TABELELOR OPERAȚIONALE, ISTORIC INTERN, AUDIT & STAGING
-- (`price_observations`, `promotions` și toate tabelele de indexare/calitate/import)
-- Citirea de către clienți se face exclusiv prin API-ul backend (/api/catalog/*).
-- ============================================================================
DO $$
DECLARE
  tbl TEXT;
  pol RECORD;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'price_observations', 'promotions',
    'data_sources', 'product_match_candidates', 'source_sync_runs',
    'retailer_collectors', 'indexing_locks', 'retailer_products',
    'product_matches', 'indexing_jobs', 'indexing_runs',
    'quality_anomalies', 'quality_recollection_queue', 'daily_quality_reports',
    'catalog_sources', 'catalog_documents', 'catalog_import_runs',
    'catalog_extracted_offers', 'catalog_import_errors'
  ]
  LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
      FOR pol IN
        SELECT policyname FROM pg_policies
        WHERE schemaname = 'public' AND tablename = tbl
      LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', pol.policyname, tbl);
      END LOOP;
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO service_role USING (true) WITH CHECK (true)',
        tbl || '_service_role_all',
        tbl
      );
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', tbl);
      EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon, authenticated', tbl);
      EXECUTE format('GRANT ALL ON TABLE public.%I TO service_role', tbl);
    END IF;
  END LOOP;

  -- Întărire privilegii pe tabelele admin/GDPR auxiliare
  IF to_regclass('public.admin_audit_logs') IS NOT NULL THEN
    ALTER TABLE public.admin_audit_logs ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS admin_audit_logs_service_role_all ON public.admin_audit_logs;
    CREATE POLICY admin_audit_logs_service_role_all ON public.admin_audit_logs
      FOR ALL TO service_role USING (true) WITH CHECK (true);
    REVOKE ALL ON TABLE public.admin_audit_logs FROM PUBLIC, anon, authenticated;
    GRANT SELECT, INSERT ON TABLE public.admin_audit_logs TO authenticated;
    GRANT ALL ON TABLE public.admin_audit_logs TO service_role;
  END IF;

  IF to_regclass('public.catalog_publish_schedules') IS NOT NULL THEN
    ALTER TABLE public.catalog_publish_schedules ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON TABLE public.catalog_publish_schedules FROM PUBLIC, anon, authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.catalog_publish_schedules TO authenticated;
    GRANT ALL ON TABLE public.catalog_publish_schedules TO service_role;
  END IF;

  IF to_regclass('public.gdpr_operation_logs') IS NOT NULL THEN
    ALTER TABLE public.gdpr_operation_logs ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS gdpr_operation_logs_service_role_all ON public.gdpr_operation_logs;
    CREATE POLICY gdpr_operation_logs_service_role_all ON public.gdpr_operation_logs
      FOR ALL TO service_role USING (true) WITH CHECK (true);
    REVOKE ALL ON TABLE public.gdpr_operation_logs FROM PUBLIC, anon, authenticated;
    GRANT ALL ON TABLE public.gdpr_operation_logs TO service_role;
  END IF;
END $$;

-- ============================================================================
-- PAS 5B: FUNCȚIE TRANZACȚIONALĂ ATOMICĂ PENTRU ȘTERGEREA PRODUSELOR (RPC)
-- Elimină riscul TOCTOU și modificările parțiale atunci când backend-ul rulează
-- exclusiv prin Supabase REST (`service_role`).
-- ============================================================================
CREATE OR REPLACE FUNCTION public.safe_delete_products(p_product_ids TEXT[])
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_jwt_role TEXT := COALESCE(
    NULLIF(current_setting('request.jwt.claim.role', true), ''),
    NULLIF(auth.jwt() ->> 'role', ''),
    ''
  );
  v_is_privileged BOOLEAN := (
    (
      current_user IN ('service_role', 'postgres', 'supabase_admin')
      AND v_jwt_role NOT IN ('anon', 'authenticated')
    )
    OR v_jwt_role = 'service_role'
  );
  v_requested TEXT[];
  v_blocked TEXT[] := ARRAY[]::TEXT[];
  v_eligible TEXT[] := ARRAY[]::TEXT[];
  v_deleted_count INTEGER := 0;
  v_req TEXT;
  v_subtree TEXT[];
  v_has_obs BOOLEAN;
BEGIN
  IF NOT v_is_privileged THEN
    RAISE EXCEPTION 'Operațiunea safe_delete_products este permisă exclusiv pe server (service_role).' USING ERRCODE = '42501';
  END IF;

  SELECT COALESCE(array_agg(DISTINCT trim(x)), ARRAY[]::TEXT[])
  INTO v_requested
  FROM unnest(COALESCE(p_product_ids, ARRAY[]::TEXT[])) AS x
  WHERE trim(COALESCE(x, '')) <> '';

  IF coalesce(array_length(v_requested, 1), 0) = 0 THEN
    RETURN jsonb_build_object(
      'deletedCount', 0,
      'blockedCount', 0,
      'blockedIds', '[]'::jsonb
    );
  END IF;

  FOREACH v_req IN ARRAY v_requested
  LOOP
    WITH RECURSIVE descendants AS (
      SELECT id AS node_id, ARRAY[id::text]::text[] AS path, 0 AS depth
      FROM public.products
      WHERE id = v_req
      UNION ALL
      SELECT p.id AS node_id, (d.path || p.id::text)::text[], d.depth + 1
      FROM public.products p
      JOIN descendants d ON p.canonical_product_id = d.node_id
      WHERE NOT (p.id::text = ANY(d.path))
        AND d.depth < 16
    )
    SELECT COALESCE(array_agg(DISTINCT node_id), ARRAY[v_req]::TEXT[])
    INTO v_subtree
    FROM descendants;

    SELECT EXISTS (
      SELECT 1 FROM public.price_observations po
      WHERE po.product_id = ANY(v_subtree)
    ) INTO v_has_obs;

    IF v_has_obs THEN
      v_blocked := array_append(v_blocked, v_req);
    ELSE
      v_eligible := array_cat(v_eligible, v_subtree);
    END IF;
  END LOOP;

  SELECT COALESCE(array_agg(DISTINCT x), ARRAY[]::TEXT[])
  INTO v_eligible
  FROM unnest(v_eligible) AS x;

  IF coalesce(array_length(v_eligible, 1), 0) > 0 THEN
    DELETE FROM public.product_offers WHERE product_id = ANY(v_eligible);
    DELETE FROM public.promotions WHERE product_id = ANY(v_eligible);
    DELETE FROM public.retailer_products WHERE product_id = ANY(v_eligible);
    DELETE FROM public.product_match_candidates WHERE matched_product_id = ANY(v_eligible);
    DELETE FROM public.product_matches WHERE product_id = ANY(v_eligible);
    DELETE FROM public.products WHERE id = ANY(v_eligible);
    GET DIAGNOSTICS v_deleted_count = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'deletedCount', v_deleted_count,
    'blockedCount', coalesce(array_length(v_blocked, 1), 0),
    'blockedIds', to_jsonb(v_blocked)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.safe_delete_products(TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.safe_delete_products(TEXT[]) TO service_role;

-- ============================================================================
-- PAS 6: VERIFICĂRI POST-MIGRARE (ASSERT INTEGRITATE RLS, TRIGGER & APPEND-ONLY)
-- ============================================================================
DO $$
DECLARE
  v_unprotected TEXT[];
  v_unsafe_policies INTEGER := 0;
  v_bad_profile_delete INTEGER := 0;
  v_bad_funcs INTEGER := 0;
  v_has_append_only_trigger BOOLEAN := FALSE;
BEGIN
  SELECT array_agg(c.relname) INTO v_unprotected
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind = 'r'
    AND c.relname IN (
      'profiles', 'app_users', 'app_sessions', 'receipt_products',
      'stores', 'products', 'product_offers', 'price_observations', 'promotions',
      'data_sources', 'product_match_candidates', 'source_sync_runs',
      'retailer_collectors', 'indexing_locks', 'retailer_products',
      'product_matches', 'indexing_jobs', 'indexing_runs',
      'quality_anomalies', 'quality_recollection_queue', 'daily_quality_reports',
      'catalog_sources', 'catalog_documents', 'catalog_import_runs',
      'catalog_extracted_offers', 'catalog_import_errors'
    )
    AND c.relrowsecurity = false;

  IF v_unprotected IS NOT NULL AND array_length(v_unprotected, 1) > 0 THEN
    RAISE EXCEPTION 'Post-check eșuat: tabele fără RLS activ: %', v_unprotected;
  END IF;

  SELECT count(*) INTO v_unsafe_policies
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename IN (
      'app_users', 'app_sessions', 'receipt_products',
      'stores', 'products', 'product_offers', 'price_observations', 'promotions',
      'data_sources', 'product_match_candidates', 'source_sync_runs',
      'retailer_collectors', 'indexing_locks', 'retailer_products',
      'product_matches', 'indexing_jobs', 'indexing_runs',
      'quality_anomalies', 'quality_recollection_queue', 'daily_quality_reports',
      'catalog_sources', 'catalog_documents', 'catalog_import_runs',
      'catalog_extracted_offers', 'catalog_import_errors'
    )
    AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
    AND ('anon' = ANY(roles) OR 'authenticated' = ANY(roles) OR 'public' = ANY(roles));

  IF v_unsafe_policies > 0 THEN
    RAISE EXCEPTION 'Post-check eșuat: există % politici de scriere expuse spre anon/authenticated.', v_unsafe_policies;
  END IF;

  SELECT count(*) INTO v_bad_profile_delete
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'profiles'
    AND cmd IN ('DELETE', 'ALL')
    AND ('anon' = ANY(roles) OR 'authenticated' = ANY(roles) OR 'public' = ANY(roles));

  IF v_bad_profile_delete > 0 THEN
    RAISE EXCEPTION 'Post-check eșuat: profiles permite DELETE din anon/authenticated/public.';
  END IF;

  SELECT count(*) INTO v_bad_funcs
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND (
      (
        p.proname = 'handle_new_user_profile'
        AND (p.prosecdef IS NOT TRUE OR p.proconfig IS NULL OR NOT ('search_path=public' = ANY(p.proconfig)))
      )
      OR (
        p.proname = 'protect_profile_role'
        AND (p.prosecdef IS TRUE OR p.proconfig IS NULL OR NOT ('search_path=public' = ANY(p.proconfig)))
      )
    );

  IF v_bad_funcs > 0 THEN
    RAISE EXCEPTION 'Post-check eșuat: funcțiile de profil nu respectă SECURITY DEFINER/INVOKER + search_path=public.';
  END IF;

  IF to_regclass('public.price_observations') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1 FROM pg_trigger t
      WHERE t.tgrelid = 'public.price_observations'::regclass
        AND t.tgname = 'trg_protect_price_observations'
        AND t.tgenabled <> 'D'
    ) INTO v_has_append_only_trigger;

    IF NOT v_has_append_only_trigger THEN
      RAISE EXCEPTION 'Post-check eșuat: trigger-ul append-only trg_protect_price_observations lipsește sau este dezactivat.';
    END IF;
  END IF;

  RAISE NOTICE '[POST-CHECK] Toate verificările RLS, politici, trigger admin și append-only au trecut cu succes.';
END $$;

-- [runner-managed tx: COMMIT]

-- ============================================================================
-- ROLLBACK SIGUR (exclusiv manual, dacă o compatibilitate neașteptată o cere)
-- NOTĂ DE SECURITATE: Rollback-ul NU redeschide escaladarea is_admin în trigger,
-- NU elimină RLS de pe app_users / app_sessions / profiles / receipt_products
-- și NU acordă privilegii de scriere către anon/authenticated.
-- ============================================================================
