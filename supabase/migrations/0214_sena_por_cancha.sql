-- ============================================================================
-- 0214_sena_por_cancha.sql
--
-- Seña configurable POR CANCHA (cada club decide) + exención por turno.
--
-- Problema: la seña se calculaba siempre con la config del CLUB
-- (clubes.sena_porcentaje + config.deposito) y se aplicaba a TODAS las
-- canchas en reservas desde la app. No había forma de decir "esta cancha
-- pide seña y esta otra no", ni de eximir la seña en un turno puntual.
--
-- Modelo (tri-estado para no romper nada existente):
--   canchas.sena_requerida:
--     NULL  → hereda el comportamiento del club (como hoy: seña según
--             config.deposito/sena_porcentaje). DEFAULT para canchas
--             existentes y nuevas salvo que el club la configure.
--     TRUE  → la cancha requiere seña en reservas de la app.
--     FALSE → la cancha NO cobra seña aunque el club la tenga configurada.
--   canchas.sena_tipo / sena_valor:
--     override opcional del tipo/monto de seña de ESA cancha
--     ('porcentaje' | 'fijo'). NULL = usar la config del club.
--   reservas.exenta_sena:
--     marca de auditoría: el admin decidió NO cobrar seña en ESTE turno
--     puntual (la cancha sigue pidiendo seña para futuros alquileres).
--     La setea el frontend con UPDATE directo (RLS de reservas ya permite
--     update a usuarios del club).
--
-- fn_reservar_desde_app: misma firma que 0171. Resolución de seña:
--   1. sena_requerida = FALSE        → monto_sena = 0
--   2. sena_tipo/sena_valor de cancha?? config.deposito del club
--   3. fijo → LEAST(valor, total); porcentaje → ROUND(total*valor/100,2)
-- ============================================================================

BEGIN;

-- ── 1. Columnas en canchas ────────────────────────────────────────────────
ALTER TABLE public.canchas
  ADD COLUMN IF NOT EXISTS sena_requerida BOOLEAN,
  ADD COLUMN IF NOT EXISTS sena_tipo VARCHAR(20)
    CHECK (sena_tipo IS NULL OR sena_tipo IN ('porcentaje', 'fijo')),
  ADD COLUMN IF NOT EXISTS sena_valor NUMERIC(12,2)
    CHECK (sena_valor IS NULL OR sena_valor >= 0);

COMMENT ON COLUMN public.canchas.sena_requerida IS
  'NULL = hereda config de seña del club (comportamiento previo a 0214).
   TRUE = reservas desde la app deben pagar seña. FALSE = no se cobra seña
   en:: esta cancha aunque el club la tenga configurada.';

COMMENT ON COLUMN public.canchas.sena_tipo IS
  'Override del tipo de seña para:: esta cancha: porcentaje|fijo.
   NULL = usa el tipo configurado a nivel club (config.deposito.sena_tipo).';

COMMENT ON COLUMN public.canchas.sena_valor IS
  'Override del valor: % del total si tipo=porcentaje, monto fijo si
   tipo=fijo. NULL = usa el valor del club.';

-- ── 2. Columna en reservas ────────────────────────────────────────────────
ALTER TABLE public.reservas
  ADD COLUMN IF NOT EXISTS exenta_sena BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN public.reservas.exenta_sena IS
  'TRUE = el admin eximió la seña en:: este turno puntual (auditoría).
   No afecta la config de la cancha ni futuros alquileres.';

-- ── 3. fn_reservar_desde_app con resolución de seña por cancha ────────────
CREATE OR REPLACE FUNCTION public.fn_reservar_desde_app(
  p_cancha_id BIGINT,
  p_fecha DATE,
  p_hora_inicio TIME,
  p_duracion_min INTEGER
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user_id UUID := auth.uid();
  v_jugador_app jugadores_app%ROWTYPE;
  v_club_id BIGINT;
  v_cancha_nombre TEXT;
  v_cancha_tarifa_id BIGINT;
  v_cancha_sena_requerida BOOLEAN;
  v_cancha_sena_tipo VARCHAR(20);
  v_cancha_sena_valor NUMERIC(12,2);
  v_club_nombre TEXT;
  v_cbu_alias TEXT;
  v_nombre_banco TEXT;
  v_sena_porcentaje NUMERIC;
  v_club_instagram TEXT;
  v_config JSONB;
  v_hora_fin TIME;
  v_tarifa_id BIGINT;
  v_monto_total DECIMAL(12,2);
  v_monto_sena DECIMAL(12,2);
  v_sena_tipo TEXT;
  v_sena_valor NUMERIC;
  v_jugador_id BIGINT;
  v_reserva_id BIGINT;
  v_email TEXT;
BEGIN
  IF v_user_id IS NULL THEN RAISE EXCEPTION 'Sin sesión activa'; END IF;

  SELECT * INTO v_jugador_app
  FROM jugadores_app WHERE auth_user_id = v_user_id AND activo = TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Completá tu perfil antes de reservar'; END IF;

  SELECT email INTO v_email FROM auth.users WHERE id = v_jugador_app.auth_user_id;

  SELECT c.club_id, c.nombre, c.tarifa_id,
         c.sena_requerida, c.sena_tipo, c.sena_valor
  INTO v_club_id, v_cancha_nombre, v_cancha_tarifa_id,
       v_cancha_sena_requerida, v_cancha_sena_tipo, v_cancha_sena_valor
  FROM canchas c WHERE c.id = p_cancha_id AND c.activa = TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cancha no disponible'; END IF;

  SELECT cl.nombre, cl.cbu_alias, cl.nombre_banco, cl.sena_porcentaje, cl.instagram, cl.config
  INTO v_club_nombre, v_cbu_alias, v_nombre_banco, v_sena_porcentaje, v_club_instagram, v_config
  FROM clubes cl WHERE cl.id = v_club_id AND cl.activo = TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Club no disponible'; END IF;

  IF v_cbu_alias IS NULL AND v_config IS NOT NULL THEN
    v_cbu_alias := v_config->'deposito'->>'transferencia_alias';
  END IF;

  v_hora_fin := fn_calcular_hora_fin(p_hora_inicio, p_duracion_min);

  UPDATE public.reservas
  SET estado = 'cancelada',
      mp_estado = 'expirada',
      observaciones = concat_ws(E'\n', NULLIF(observaciones, ''), 'Pre-reserva MP vencida sin pago.')
  WHERE club_id = v_club_id
    AND cancha_id = p_cancha_id
    AND fecha = p_fecha
    AND estado = 'pendiente'
    AND mp_estado = 'pre_reserva'
    AND mp_expira_en <= NOW();

  IF EXISTS (
    SELECT 1 FROM clases c
    WHERE c.club_id = v_club_id
      AND c.cancha_id = p_cancha_id
      AND c.activa = TRUE
      AND (
        (c.es_recurrente IS NOT FALSE AND EXTRACT(ISODOW FROM p_fecha)::INT = ANY(c.dias_semana))
        OR (c.es_recurrente IS FALSE AND c.fecha_clase = p_fecha)
      )
      AND NOT EXISTS (
        SELECT 1 FROM clase_ocurrencias co
        WHERE co.clase_id = c.id
          AND co.fecha = p_fecha
          AND co.estado IN ('cancelada', 'liberada')
      )
      AND tsrange(
        (p_fecha + c.hora_inicio)::timestamp,
        (p_fecha + c.hora_inicio + (c.duracion_min || ' minutes')::interval)::timestamp
      ) && tsrange(
        (p_fecha + p_hora_inicio)::timestamp,
        (p_fecha + p_hora_inicio + (p_duracion_min || ' minutes')::interval)::timestamp
      )
  ) THEN
    RAISE EXCEPTION 'Ese horario coincide con una clase configurada en la cancha.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM turnos_fijos tf
    WHERE tf.club_id = v_club_id
      AND tf.cancha_id = p_cancha_id
      AND tf.activo = TRUE
      AND tf.dia_semana = EXTRACT(ISODOW FROM p_fecha)::INT
      AND tf.fecha_desde <= p_fecha
      AND (tf.fecha_hasta IS NULL OR tf.fecha_hasta >= p_fecha)
      AND tsrange(
        ('1970-01-01'::date + tf.hora_inicio)::timestamp,
        ('1970-01-01'::date + tf.hora_inicio + (tf.duracion_min || ' minutes')::interval)::timestamp
      ) && tsrange(
        ('1970-01-01'::date + p_hora_inicio)::timestamp,
        ('1970-01-01'::date + p_hora_inicio + (p_duracion_min || ' minutes')::interval)::timestamp
      )
      AND NOT EXISTS (
        SELECT 1 FROM reservas r_cancel
        WHERE r_cancel.club_id = v_club_id
          AND r_cancel.turno_fijo_id = tf.id
          AND r_cancel.fecha = p_fecha
          AND r_cancel.estado = 'cancelada'
      )
  ) THEN
    RAISE EXCEPTION 'El turno ya no está disponible (reservado para turno fijo).';
  END IF;

  IF EXISTS (
    SELECT 1 FROM reservas r
    WHERE r.club_id = v_club_id
      AND r.cancha_id = p_cancha_id
      AND r.fecha = p_fecha
      AND r.estado NOT IN ('cancelada')
      AND tsrange(
        (p_fecha + r.hora_inicio)::timestamp,
        (p_fecha + r.hora_inicio + (r.duracion_min || ' minutes')::interval)::timestamp
      ) && tsrange(
        (p_fecha + p_hora_inicio)::timestamp,
        (p_fecha + p_hora_inicio + (p_duracion_min || ' minutes')::interval)::timestamp
      )
  ) THEN
    RAISE EXCEPTION 'El turno ya no está disponible. Elegí otro horario.';
  END IF;

  IF v_cancha_tarifa_id IS NOT NULL THEN
    SELECT id, monto INTO v_tarifa_id, v_monto_total
    FROM tarifas
    WHERE id = v_cancha_tarifa_id AND activa = TRUE;
  END IF;

  IF v_tarifa_id IS NULL THEN
    SELECT id, monto INTO v_tarifa_id, v_monto_total
    FROM tarifas
    WHERE club_id = v_club_id AND activa = TRUE
      AND (vigente_desde IS NULL OR vigente_desde <= p_fecha)
      AND (vigente_hasta IS NULL OR vigente_hasta >= p_fecha)
      AND (
        dias_semana IS NULL
        OR EXTRACT(ISODOW FROM p_fecha)::INT = ANY(dias_semana)
      )
      AND (
        (desde_hora IS NULL AND hasta_hora IS NULL)
        OR (p_hora_inicio >= desde_hora AND p_hora_inicio < hasta_hora)
      )
      AND (duracion_min IS NULL OR duracion_min = p_duracion_min)
    ORDER BY duracion_min NULLS LAST, vigente_desde DESC NULLS LAST
    LIMIT 1;
  END IF;

  IF v_tarifa_id IS NULL THEN
    RAISE EXCEPTION 'No hay tarifas disponibles para este slot.';
  END IF;

  SELECT id INTO v_jugador_id FROM jugadores
  WHERE club_id = v_club_id
    AND (
      (v_email IS NOT NULL AND email = v_email)
      OR (v_jugador_app.telefono IS NOT NULL AND telefono = v_jugador_app.telefono)
    )
    AND activo = TRUE
  LIMIT 1;

  IF NOT FOUND THEN
    INSERT INTO jugadores(club_id, nombre, email, telefono, activo)
    VALUES (
      v_club_id,
      COALESCE(v_jugador_app.nombre_display, 'Jugador App'),
      v_email,
      v_jugador_app.telefono,
      TRUE
    )
    RETURNING id INTO v_jugador_id;
  END IF;

  -- ── Seña por cancha (0214) ────────────────────────────────────────────
  -- FALSE explícito → la cancha no cobra seña aunque el club la tenga.
  -- NULL o TRUE → se resuelve tipo/valor: override de la cancha primero,
  -- después la config del club (config.deposito + sena_porcentaje).
  IF v_cancha_sena_requerida IS FALSE THEN
    v_monto_sena := 0;
  ELSE
    v_sena_tipo := COALESCE(
      v_cancha_sena_tipo,
      v_config->'deposito'->>'sena_tipo',
      'porcentaje'
    );
    v_sena_valor := COALESCE(
      v_cancha_sena_valor,
      (v_config->'deposito'->>'sena_valor')::NUMERIC,
      v_sena_porcentaje
    );

    IF v_sena_tipo = 'fijo' THEN
      v_monto_sena := LEAST(COALESCE(v_sena_valor, 0), v_monto_total);
    ELSE
      v_monto_sena := ROUND((v_monto_total * COALESCE(v_sena_valor, 0) / 100.0), 2);
    END IF;
  END IF;

  INSERT INTO reservas (
    club_id, cancha_id, jugador_id, fecha, hora_inicio, hora_fin,
    duracion_min, tarifa_id, monto_total, monto_sena, monto_pagado,
    estado, observaciones
  ) VALUES (
    v_club_id, p_cancha_id, v_jugador_id, p_fecha, p_hora_inicio, v_hora_fin,
    p_duracion_min, v_tarifa_id, v_monto_total, v_monto_sena, 0,
    'pendiente', 'Reservado desde la aplicación móvil.'
  )
  RETURNING id INTO v_reserva_id;

  INSERT INTO reserva_jugadores (club_id, reserva_id, jugador_id, es_titular)
  VALUES (v_club_id, v_reserva_id, v_jugador_id, TRUE);

  RETURN json_build_object(
    'reserva_id', v_reserva_id,
    'cancha_nombre', v_cancha_nombre,
    'club_nombre', v_club_nombre,
    'fecha', p_fecha,
    'hora_inicio', p_hora_inicio,
    'hora_fin', v_hora_fin,
    'duracion_min', p_duracion_min,
    'monto_total', v_monto_total,
    'monto_sena', v_monto_sena,
    'cbu_alias', v_cbu_alias,
    'nombre_banco', v_nombre_banco,
    'club_instagram', v_club_instagram
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_reservar_desde_app(BIGINT, DATE, TIME, INTEGER)
  FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.fn_reservar_desde_app(BIGINT, DATE, TIME, INTEGER) IS
  'Reserva un slot desde la app del jugador. SECURITY DEFINER. 0171:
   respeta turnos fijos liberados. 0214: la seña se resuelve por cancha
   (sena_requerida/sena_tipo/sena_valor) con fallback a la config del club.';

COMMIT;
