-- ============================================================================
-- 0212_whatsapp_recordatorios.sql
--
-- WhatsApp Business API (Meta Cloud API) — fase 1: recordatorios automáticos
-- a titulares de turnos fijos el día del turno.
--
-- 1. club_whatsapp_config: credenciales de WhatsApp por club.
--    Mismo patrón que club_mercadopago_config (0087): tabla dedicada,
--    RLS solo-admin, el access_token nunca se expone a no-admins.
--
--    Campos:
--      - phone_number_id: ID del número emisor en Meta (no es secreto, va en la URL).
--      - waba_id: WhatsApp Business Account ID (para gestionar templates).
--      - access_token: token del system user (SECRETO — solo admin del club lo lee).
--      - numero_mostrar: número legible para la UI (+54 9 ...).
--      - template_name / idioma_template: plantilla aprobada por Meta que se
--        usa para el recordatorio proactivo (los mensajes iniciados por el
--        negocio fuera de la ventana de 24hs REQUIEREN template aprobado).
--      - parametros_template: texto informativo de los parámetros en orden
--        (solo documentación para la UI; el envío real arma los params en
--        la edge function con orden fijo).
--
--    CONVENCIÓN DE PARÁMETROS DEL TEMPLATE (body, en orden):
--      {{1}} nombre del jugador/titular
--      {{2}} nombre del club
--      {{3}} cancha
--      {{4}} fecha del turno (DD/MM/YYYY)
--      {{5}} hora del turno (HH:MM)
--
-- 2. whatsapp_recordatorios_envios: log de envíos (idempotencia + auditoría).
--    UNIQUE(reserva_id): una reserva = un recordatorio. La edge function
--    solo envía si no existe fila con estado='enviado' para esa reserva.
--    Las filas 'fallido'/'omitido' permiten reintento en la próxima corrida.
--
-- 3. scheduling: pg_cron NO está habilitado por defecto en Supabase.
--    Programar la edge function `whatsapp-recordatorios` una vez al día a
--    las 08:00 hora Argentina (11:00 UTC) — ver instrucciones al final.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. club_whatsapp_config
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.club_whatsapp_config (
  club_id BIGINT PRIMARY KEY REFERENCES public.clubes(id) ON DELETE CASCADE,
  activo BOOLEAN NOT NULL DEFAULT FALSE,

  phone_number_id TEXT,
  waba_id TEXT,
  access_token TEXT,
  numero_mostrar VARCHAR(40),

  template_name VARCHAR(120) NOT NULL DEFAULT 'recordatorio_turno',
  idioma_template VARCHAR(10) NOT NULL DEFAULT 'es_AR',

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.club_whatsapp_config IS
  'Credenciales de WhatsApp Business (Meta Cloud API) por club. RLS: solo
   admin del club. El access_token es secreto — nunca exponer a frontend
   de no-admin ni a la vista pública de clubes.';

COMMENT ON COLUMN public.club_whatsapp_config.template_name IS
  'Nombre de la plantilla aprobada en Meta que se usa para mensajes
   proactivos (recordatorios). Debe existir en la WABA del club con los
   5 parámetros de la convención documentada en 0212.';

ALTER TABLE public.club_whatsapp_config ENABLE ROW LEVEL SECURITY;

CREATE POLICY "club_wa_config_select_admin" ON public.club_whatsapp_config
  FOR SELECT TO authenticated
  USING (
    auth.uid() IN (
      SELECT id FROM public.usuarios
      WHERE club_id = club_whatsapp_config.club_id
        AND rol = 'admin' AND activo = true
    )
  );

CREATE POLICY "club_wa_config_insert_admin" ON public.club_whatsapp_config
  FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() IN (
      SELECT id FROM public.usuarios
      WHERE club_id = club_whatsapp_config.club_id
        AND rol = 'admin' AND activo = true
    )
  );

CREATE POLICY "club_wa_config_update_admin" ON public.club_whatsapp_config
  FOR UPDATE TO authenticated
  USING (
    auth.uid() IN (
      SELECT id FROM public.usuarios
      WHERE club_id = club_whatsapp_config.club_id
        AND rol = 'admin' AND activo = true
    )
  );

CREATE POLICY "club_wa_config_delete_admin" ON public.club_whatsapp_config
  FOR DELETE TO authenticated
  USING (
    auth.uid() IN (
      SELECT id FROM public.usuarios
      WHERE club_id = club_whatsapp_config.club_id
        AND rol = 'admin' AND activo = true
    )
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON public.club_whatsapp_config TO authenticated;
GRANT SELECT ON public.club_whatsapp_config TO service_role;

-- ============================================================================
-- 2. whatsapp_recordatorios_envios
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.whatsapp_recordatorios_envios (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id) ON DELETE CASCADE,
  reserva_id BIGINT NOT NULL REFERENCES public.reservas(id) ON DELETE CASCADE,
  turno_fijo_id BIGINT REFERENCES public.turnos_fijos(id) ON DELETE SET NULL,
  jugador_id BIGINT REFERENCES public.jugadores(id) ON DELETE SET NULL,
  telefono TEXT NOT NULL,
  fecha_turno DATE NOT NULL,
  estado VARCHAR(20) NOT NULL
    CHECK (estado IN ('enviado', 'fallido', 'omitido')),
  meta_message_id TEXT,
  error TEXT,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT whatsapp_recordatorios_reserva_unica UNIQUE (reserva_id)
);

COMMENT ON TABLE public.whatsapp_recordatorios_envios IS
  'Log de recordatorios de turno fijo enviados por WhatsApp. Solo escribe
   la edge function whatsapp-recordatorios (service_role). El admin del
   club puede leer el historial de su club.';

COMMENT ON COLUMN public.whatsapp_recordatorios_envios.estado IS
  'enviado = entregado a la API de Meta (messages aceptado).
   fallido = la API rechazó o hubo error de red (se reintenta mañana).
   omitido = no se envió por falta de teléfono/config (no reintenta).';

CREATE INDEX idx_wa_recordatorios_club_fecha
  ON public.whatsapp_recordatorios_envios (club_id, fecha_turno DESC);

ALTER TABLE public.whatsapp_recordatorios_envios ENABLE ROW LEVEL SECURITY;

-- Solo lectura para admin del club. Sin políticas de escritura: las
-- escrituras las hace la edge function con service_role (bypassea RLS).
CREATE POLICY "wa_recordatorios_select_admin" ON public.whatsapp_recordatorios_envios
  FOR SELECT TO authenticated
  USING (
    auth.uid() IN (
      SELECT id FROM public.usuarios
      WHERE club_id = whatsapp_recordatorios_envios.club_id
        AND rol = 'admin' AND activo = true
    )
  );

GRANT SELECT ON public.whatsapp_recordatorios_envios TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.whatsapp_recordatorios_envios TO service_role;

-- ============================================================================
-- 3. Instrucciones de scheduling (NO ejecutar acá — requiere pg_cron/pg_net
--    habilitados en el proyecto; se configuran una sola vez):
--
--    Opción A — Supabase Dashboard → Edge Functions → whatsapp-recordatorios
--      → Pestaña "Schedules" → cron "0 11 * * *" (08:00 Argentina = 11:00 UTC).
--
--    Opción B — SQL (si pg_cron + pg_net están habilitados):
--
--      CREATE EXTENSION IF NOT EXISTS pg_cron;
--      CREATE EXTENSION IF NOT EXISTS pg_net;
--      SELECT cron.schedule(
--        'whatsapp-recordatorios-diario',
--        '0 11 * * *',
--        $$
--        SELECT net.http_post(
--          url := 'https://<project-ref>.supabase.co/functions/v1/whatsapp-recordatorios',
--          headers := jsonb_build_object(
--            'Authorization', 'Bearer <service_role_key>',
--            'Content-Type', 'application/json'
--          ),
--          body := '{}'::jsonb
--        );
--        $$
--      );
-- ============================================================================

COMMIT;
