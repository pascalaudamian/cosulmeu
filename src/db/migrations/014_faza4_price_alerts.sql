-- =========================================================================
-- MIGRARE 014: FAZA 4 — PRICE ALERTS, IDEMPOTENCY & AUDIT EVENTS
-- Reconciliere dedupe_key / idempotency_key, RLS strict per utilizator,
-- politici explicite authenticated + service_role, re-rulare idempotentă.
-- =========================================================================

-- 1. Extindere tabel public.price_alerts pentru product_watch, cooldown, rearming & audit
ALTER TABLE public.price_alerts
  ADD COLUMN IF NOT EXISTS min_drop_percent NUMERIC(5, 2),
  ADD COLUMN IF NOT EXISTS cooldown_hours INTEGER NOT NULL DEFAULT 24,
  ADD COLUMN IF NOT EXISTS rearm_state VARCHAR(32) NOT NULL DEFAULT 'armed',
  ADD COLUMN IF NOT EXISTS trigger_cycle INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_trigger_reason_ro TEXT,
  ADD COLUMN IF NOT EXISTS last_source_offer_id VARCHAR(120),
  ADD COLUMN IF NOT EXISTS last_source_quality_status VARCHAR(32),
  ADD COLUMN IF NOT EXISTS last_rearmed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_skipped_reason_ro TEXT,
  ADD COLUMN IF NOT EXISTS trigger_history JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'price_alerts_alert_type_check'
      AND conrelid = 'public.price_alerts'::regclass
  ) THEN
    ALTER TABLE public.price_alerts DROP CONSTRAINT price_alerts_alert_type_check;
  END IF;

  ALTER TABLE public.price_alerts
    ADD CONSTRAINT price_alerts_alert_type_check
    CHECK (alert_type IN ('below_target', 'any_drop', 'interval_low', 'product_watch'));

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'price_alerts_rearm_state_check'
      AND conrelid = 'public.price_alerts'::regclass
  ) THEN
    ALTER TABLE public.price_alerts
      ADD CONSTRAINT price_alerts_rearm_state_check
      CHECK (rearm_state IN ('armed', 'triggered_locked'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'price_alerts_cooldown_hours_check'
      AND conrelid = 'public.price_alerts'::regclass
  ) THEN
    ALTER TABLE public.price_alerts
      ADD CONSTRAINT price_alerts_cooldown_hours_check
      CHECK (cooldown_hours >= 0 AND cooldown_hours <= 720);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_price_alerts_user_rearm
  ON public.price_alerts (user_id, is_active, rearm_state, last_triggered_at DESC);

-- 2. Extindere și reconciliere public.price_alert_notifications (dedupe_key + idempotency_key)
ALTER TABLE public.price_alert_notifications
  ADD COLUMN IF NOT EXISTS dedupe_key VARCHAR(255),
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255),
  ADD COLUMN IF NOT EXISTS reason_ro TEXT,
  ADD COLUMN IF NOT EXISTS source_offer_id VARCHAR(120),
  ADD COLUMN IF NOT EXISTS quality_status VARCHAR(32),
  ADD COLUMN IF NOT EXISTS observed_interval_days SMALLINT,
  ADD COLUMN IF NOT EXISTS observed_observations_count INTEGER,
  ADD COLUMN IF NOT EXISTS trigger_cycle INTEGER;

UPDATE public.price_alert_notifications
SET dedupe_key = COALESCE(NULLIF(dedupe_key, ''), NULLIF(idempotency_key, ''), id::text)
WHERE dedupe_key IS NULL OR dedupe_key = '';

ALTER TABLE public.price_alert_notifications
  ALTER COLUMN dedupe_key SET NOT NULL;

DO $$
DECLARE
  c_name TEXT;
BEGIN
  SELECT conname INTO c_name
  FROM pg_constraint
  WHERE conrelid = 'public.price_alert_notifications'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%alert_type%';

  IF c_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.price_alert_notifications DROP CONSTRAINT %I', c_name);
  END IF;

  ALTER TABLE public.price_alert_notifications
    ADD CONSTRAINT price_alert_notifications_alert_type_check
    CHECK (alert_type IN ('below_target', 'any_drop', 'interval_low', 'product_watch'));

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.price_alert_notifications'::regclass
      AND conname = 'uq_user_price_alert_notification_dedupe'
  ) AND NOT EXISTS (
    SELECT 1 FROM pg_indexes
    WHERE schemaname = 'public'
      AND tablename = 'price_alert_notifications'
      AND indexname = 'uq_user_price_alert_notification_dedupe'
  ) THEN
    ALTER TABLE public.price_alert_notifications
      ADD CONSTRAINT uq_user_price_alert_notification_dedupe UNIQUE (user_id, dedupe_key);
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_user_price_alert_notif_idempotency
  ON public.price_alert_notifications (user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- 3. Tabel audit & istoric declanșări / reînarmări per utilizator (RLS strict)
CREATE TABLE IF NOT EXISTS public.price_alert_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  alert_id UUID NOT NULL REFERENCES public.price_alerts(id) ON DELETE CASCADE,
  alert_type VARCHAR(32) NOT NULL CHECK (alert_type IN ('below_target', 'any_drop', 'interval_low', 'product_watch')),
  outcome VARCHAR(48) NOT NULL CHECK (
    outcome IN (
      'triggered',
      'rearmed_price_recovered',
      'rearmed_offer_expired',
      'rearmed_manual',
      'skipped_cooldown',
      'skipped_duplicate',
      'skipped_cycle_locked',
      'skipped_price_not_met',
      'skipped_ineligible_price',
      'skipped_canonical_invalid'
    )
  ),
  observed_price NUMERIC(10, 2),
  previous_price NUMERIC(10, 2),
  store_id VARCHAR(64),
  store_name VARCHAR(128),
  source_offer_id VARCHAR(120),
  quality_status VARCHAR(32),
  reason_ro TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_price_alert_events_user_alert
  ON public.price_alert_events (user_id, alert_id, created_at DESC);

-- 4. RLS & Privilegii SQL stricte pe tabelele de alerte
ALTER TABLE public.price_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_alert_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.price_alert_events ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  pol RECORD;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'price_alert_events'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.price_alert_events', pol.policyname);
  END LOOP;
END $$;

CREATE POLICY "Users can select their own price alert events"
  ON public.price_alert_events
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Users can insert their own price alert events"
  ON public.price_alert_events
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Service role full access price_alert_events"
  ON public.price_alert_events
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS price_alerts_service_role_all ON public.price_alerts;
CREATE POLICY price_alerts_service_role_all
  ON public.price_alerts
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS price_alert_notifications_service_role_all ON public.price_alert_notifications;
CREATE POLICY price_alert_notifications_service_role_all
  ON public.price_alert_notifications
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON TABLE public.price_alerts FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.price_alerts TO authenticated;
GRANT ALL ON TABLE public.price_alerts TO service_role;

REVOKE ALL ON TABLE public.price_alert_notifications FROM PUBLIC, anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.price_alert_notifications TO authenticated;
GRANT ALL ON TABLE public.price_alert_notifications TO service_role;

REVOKE ALL ON TABLE public.price_alert_events FROM PUBLIC, anon;
GRANT SELECT, INSERT ON TABLE public.price_alert_events TO authenticated;
GRANT ALL ON TABLE public.price_alert_events TO service_role;
