-- ============================================================================
-- Migración 0202: Endurecimiento del flujo de cobro de seña con Mercado Pago
-- Alinea la implementación con el spec "Flujo técnico de cobro de seña".
--   1) mp_webhook_eventos: log crudo de cada notificación (auditoría/reintentos)
--   2) club_mercadopago_config: refresh_token + expiración del access_token
--      (los tokens OAuth de MP vencen; sin esto el club queda sin cobro online)
--   3) Pre-reserva MP: ventana de pago de 15 minutos (antes 10)
-- ============================================================================

BEGIN;

-- 1) Log de eventos webhook recibidos de Mercado Pago -------------------------
CREATE TABLE IF NOT EXISTS public.mp_webhook_eventos (
  id BIGSERIAL PRIMARY KEY,
  x_request_id TEXT UNIQUE,
  tipo TEXT,
  data_id TEXT,
  firma_valida BOOLEAN,
  payload JSONB,
  procesado BOOLEAN NOT NULL DEFAULT FALSE,
  recibido_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.mp_webhook_eventos ENABLE ROW LEVEL SECURITY;

-- Solo el backend (service_role) escribe/lee; el frontend no tiene acceso.
GRANT SELECT, INSERT, UPDATE ON public.mp_webhook_eventos TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.mp_webhook_eventos_id_seq TO service_role;

-- 2) Tokens OAuth renovables ---------------------------------------------------
ALTER TABLE public.club_mercadopago_config
  ADD COLUMN IF NOT EXISTS refresh_token TEXT,
  ADD COLUMN IF NOT EXISTS token_expira_en TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS titular_nombre TEXT,
  ADD COLUMN IF NOT EXISTS cbu TEXT,
  ADD COLUMN IF NOT EXISTS alias TEXT;

-- 3) Pre-reserva MP con ventana de 15 minutos ---------------------------------
CREATE OR REPLACE FUNCTION public.fn_reservar_desde_app(
  p_cancha_id BIGINT,
  p_fecha DATE,
  p_hora_inicio TIME,
  p_duracion_min INTEGER,
  p_metodo_pago TEXT
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_jugador_app_id UUID;
  v_resultado JSON;
  v_reserva_id BIGINT;
BEGIN
  IF p_metodo_pago IS NULL OR p_metodo_pago NOT IN ('transferencia', 'mercadopago') THEN
    RAISE EXCEPTION 'Método de pago no válido.';
  END IF;

  SELECT club_id INTO v_club_id
  FROM public.canchas
  WHERE id = p_cancha_id AND activa = TRUE;

  UPDATE public.reservas
  SET estado = 'cancelada',
      mp_estado = 'expirada',
      observaciones = concat_ws(E'\n', NULLIF(observaciones, ''), 'Pre-reserva MP vencida sin pago.')
  WHERE club_id = v_club_id
    AND estado = 'pendiente'
    AND mp_estado = 'pre_reserva'
    AND mp_expira_en <= NOW();

  SELECT id INTO v_jugador_app_id
  FROM public.jugadores_app
  WHERE auth_user_id = auth.uid() AND activo = TRUE;

  IF v_jugador_app_id IS NULL THEN
    RAISE EXCEPTION 'No se encontró el perfil del jugador autenticado.';
  END IF;

  v_resultado := public.fn_reservar_desde_app(
    p_cancha_id, p_fecha, p_hora_inicio, p_duracion_min
  );
  v_reserva_id := (v_resultado->>'reserva_id')::BIGINT;

  UPDATE public.reservas
  SET jugador_app_id = v_jugador_app_id,
      metodo_pago_pre_reserva = p_metodo_pago,
      mp_estado = CASE WHEN p_metodo_pago = 'mercadopago' THEN 'pre_reserva' ELSE NULL END,
      mp_expira_en = CASE
        WHEN p_metodo_pago = 'mercadopago' THEN NOW() + INTERVAL '15 minutes'
        ELSE NULL
      END
  WHERE id = v_reserva_id;

  INSERT INTO public.notificaciones_club (
    club_id, usuario_id, reserva_id, tipo, titulo, mensaje, metadata, email_enviado
  )
  SELECT v_club_id, u.id, v_reserva_id, 'pre_reserva', 'Nueva pre-reserva de jugador',
    'Un jugador solicitó una cancha. Revisá el pago y confirmá el turno.',
    jsonb_build_object('metodo_pago', p_metodo_pago),
    ROW_NUMBER() OVER (ORDER BY u.id) > 1
  FROM public.usuarios u
  WHERE u.club_id = v_club_id AND u.activo = TRUE AND u.rol IN ('admin', 'vendedor');

  RETURN v_resultado;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_reservar_desde_app(BIGINT, DATE, TIME, INTEGER, TEXT)
  TO authenticated;

COMMIT;
