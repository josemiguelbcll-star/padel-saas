-- ============================================================================
-- 0213_whatsapp_webhook.sql
--
-- Inbox de mensajes entrantes de WhatsApp (Meta Cloud API webhook).
-- La edge function `whatsapp-webhook` (verify_jwt OFF — Meta llama sin JWT)
-- verifica el handshake GET y persiste los mensajes POST acá.
--
-- Resolución de club: el payload de Meta trae metadata.phone_number_id →
-- se matchea contra club_whatsapp_config.phone_number_id (0212). Así un
-- solo webhook sirve para TODOS los clubes/números de la WABA.
--
-- Fase 1: solo se guarda el mensaje (auditoría/base para fase 2 — bot de
-- reservas por chat). No se responde nada automáticamente todavía.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.whatsapp_mensajes_recibidos (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT REFERENCES public.clubes(id) ON DELETE SET NULL,
  phone_number_id TEXT,               -- número del club que recibió el msg
  wa_message_id TEXT,                 -- id del mensaje en Meta (dedup)
  de_telefono TEXT NOT NULL,          -- remitente (formato Meta, sin +)
  de_nombre TEXT,                     -- profile.name si Meta lo envía
  tipo VARCHAR(30) NOT NULL DEFAULT 'text',
  cuerpo TEXT,
  payload JSONB,                      -- mensaje completo de Meta (trazabilidad)
  leido BOOLEAN NOT NULL DEFAULT FALSE,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE public.whatsapp_mensajes_recibidos IS
  'Inbox de mensajes entrantes de WhatsApp Business API. Escribe solo la
   edge function whatsapp-webhook (service_role). El admin del club puede
   leer los mensajes dirigidos a su número.';

-- Dedup por wa_message_id de Meta (reintentos del webhook no duplican).
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_mensajes_wa_id_uniq
  ON public.whatsapp_mensajes_recibidos (wa_message_id)
  WHERE wa_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_wa_mensajes_club
  ON public.whatsapp_mensajes_recibidos (club_id, creado_en DESC);

ALTER TABLE public.whatsapp_mensajes_recibidos ENABLE ROW LEVEL SECURITY;

CREATE POLICY "wa_mensajes_select_admin" ON public.whatsapp_mensajes_recibidos
  FOR SELECT TO authenticated
  USING (
    auth.uid() IN (
      SELECT id FROM public.usuarios
      WHERE club_id = whatsapp_mensajes_recibidos.club_id
        AND rol = 'admin' AND activo = true
    )
  );

GRANT SELECT ON public.whatsapp_mensajes_recibidos TO authenticated;
GRANT SELECT, INSERT ON public.whatsapp_mensajes_recibidos TO service_role;

COMMIT;
