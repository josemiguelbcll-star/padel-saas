-- ============================================================================
-- 0222_reservas_app_sena_y_confirmacion.sql
--
-- Arregla el circuito de reservas desde la app del jugador. NO toca la
-- división de cuentas, los cobros, la caja, las cuentas ni las pantallas del
-- club. Las tres funciones que se recrean parten del texto vigente en
-- producción (0214, 0202 y 0152, comparadas por hash el 30/12/2026).
--
-- 1) SEÑA. fn_reservar_desde_app leía config.deposito.sena_tipo/sena_valor,
--    pero el panel guarda config.deposito.tipo/valor/obligatorio. Resultado:
--    un club con $10.000 fijos cobraba 50%, y "no obligatoria" se ignoraba.
--    La regla pasa a vivir en UNA función: fn_calcular_sena.
--      - Cancha con sena_requerida = FALSE         → sin seña.
--      - Cancha hereda y el club NO la obliga      → sin seña.
--      - Si no: valor de la cancha > valor del club > sena_porcentaje.
--      - Club que nunca guardó la config de seña   → igual que hoy
--        (sena_porcentaje).
-- 2) SIN SEÑA → el turno queda confirmado al reservar.
-- 3) MERCADO PAGO → pago validado por el servidor = turno confirmado.
--    El pago fuera de término sigue igual: lo resuelve el club.
-- 4) TRANSFERENCIA → 1 hora para subir el comprobante. Con comprobante el
--    horario queda retenido hasta que el club aprueba (fn_confirmar_reserva_club,
--    sin cambios). mp_expira_en se reutiliza como vencimiento de la seña.
--    El plazo arranca activo SOLO en el club DEMO (id 11): la app publicada
--    todavía no puede subir comprobantes. 0223 lo activa para todos y se corre
--    recién cuando el código nuevo esté en producción.
-- 5) LIBERACIÓN automática cada minuto con pg_cron.
-- 6) COMPROBANTES: la subida fallaba siempre porque el jugador no puede leer
--    `reservas` por RLS. Se registra con una función, y el bucket pasa a privado.
--
-- Las reservas ya existentes no se modifican.
-- ============================================================================

BEGIN;

-- ── 1. Regla única de seña ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_calcular_sena(
  p_cancha_id BIGINT,
  p_monto_total NUMERIC
)
RETURNS NUMERIC
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_requerida BOOLEAN;
  v_tipo TEXT;
  v_valor NUMERIC;
  v_dep JSONB;
  v_porcentaje NUMERIC;
BEGIN
  SELECT c.sena_requerida, c.sena_tipo, c.sena_valor,
         cl.config->'deposito', cl.sena_porcentaje
  INTO v_requerida, v_tipo, v_valor, v_dep, v_porcentaje
  FROM canchas c
  JOIN clubes cl ON cl.id = c.club_id
  WHERE c.id = p_cancha_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cancha no disponible'; END IF;

  IF v_requerida IS FALSE THEN RETURN 0; END IF;
  IF v_requerida IS NULL AND (v_dep->>'obligatorio')::BOOLEAN IS FALSE THEN
    RETURN 0;
  END IF;

  v_tipo := COALESCE(v_tipo, v_dep->>'tipo', v_dep->>'sena_tipo', 'porcentaje');
  v_valor := COALESCE(
    v_valor,
    (v_dep->>'valor')::NUMERIC,
    (v_dep->>'sena_valor')::NUMERIC,
    v_porcentaje,
    0
  );

  IF v_tipo = 'fijo' THEN
    RETURN GREATEST(0, LEAST(v_valor, p_monto_total));
  END IF;
  RETURN GREATEST(0, LEAST(ROUND(p_monto_total * v_valor / 100.0, 2), p_monto_total));
END;
$$;

REVOKE ALL ON FUNCTION public.fn_calcular_sena(BIGINT, NUMERIC) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_calcular_sena(BIGINT, NUMERIC) TO authenticated;

-- ── 2. Liberación de reservas sin seña ──────────────────────────────────────
-- Solo reservas de la app, pendientes, sin confirmar, sin ningún pago y con
-- plazo vencido. Las que tienen comprobante no tienen plazo (ver punto 4).
CREATE OR REPLACE FUNCTION public.fn_liberar_reservas_app_vencidas(
  p_club_id BIGINT DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cantidad INTEGER;
BEGIN
  WITH vencidas AS (
    UPDATE reservas r
    SET estado = 'cancelada',
        mp_estado = CASE WHEN r.metodo_pago_pre_reserva = 'mercadopago'
          THEN 'expirada' ELSE r.mp_estado END,
        observaciones = concat_ws(E'\n', NULLIF(r.observaciones, ''),
          CASE WHEN r.metodo_pago_pre_reserva = 'mercadopago'
            THEN 'Pre-reserva MP vencida sin pago.'
            ELSE 'Liberada: no se recibió el comprobante en 1 hora.' END)
    WHERE (p_club_id IS NULL OR r.club_id = p_club_id)
      AND r.estado = 'pendiente'
      AND r.club_confirmada_en IS NULL
      AND r.monto_pagado = 0
      AND r.mp_expira_en <= NOW()
      AND (
        (r.metodo_pago_pre_reserva = 'mercadopago' AND r.mp_estado = 'pre_reserva')
        OR (r.metodo_pago_pre_reserva = 'transferencia' AND r.mp_estado IS NULL)
      )
      AND NOT EXISTS (SELECT 1 FROM reserva_pagos rp WHERE rp.reserva_id = r.id)
    RETURNING r.id, r.club_id, r.jugador_app_id
  ), avisos AS (
    INSERT INTO notificaciones (
      jugador_app_id, titulo, mensaje, leido, fecha, tipo, metadata, club_id, link
    )
    SELECT v.jugador_app_id, 'Reserva liberada',
      'No recibimos la seña dentro del plazo y el horario quedó libre.',
      FALSE, NOW(), 'reserva_pre_reserva_expirada',
      jsonb_build_object('reserva_id', v.id), v.club_id, '/player/partidos'
    FROM vencidas v
    WHERE v.jugador_app_id IS NOT NULL
    RETURNING 1
  )
  SELECT COUNT(*) INTO v_cantidad FROM vencidas;
  RETURN v_cantidad;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_liberar_reservas_app_vencidas(BIGINT)
  FROM PUBLIC, anon, authenticated;

-- Plazo para subir el comprobante. NULL = sin vencimiento (como hasta hoy).
CREATE OR REPLACE FUNCTION public.fn_plazo_comprobante(p_club_id BIGINT)
RETURNS INTERVAL
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT CASE WHEN p_club_id = 11 THEN INTERVAL '1 hour' END;
$$;

REVOKE ALL ON FUNCTION public.fn_plazo_comprobante(BIGINT)
  FROM PUBLIC, anon, authenticated;

-- ── 3. Reserva desde la app ─────────────────────────────────────────────────
-- 3a. Versión interna: idéntica a 0214 salvo el cálculo de la seña.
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
  v_club_nombre TEXT;
  v_cbu_alias TEXT;
  v_nombre_banco TEXT;
  v_club_instagram TEXT;
  v_config JSONB;
  v_hora_fin TIME;
  v_tarifa_id BIGINT;
  v_monto_total DECIMAL(12,2);
  v_monto_sena DECIMAL(12,2);
  v_jugador_id BIGINT;
  v_reserva_id BIGINT;
  v_email TEXT;
BEGIN
  IF v_user_id IS NULL THEN RAISE EXCEPTION 'Sin sesión activa'; END IF;

  SELECT * INTO v_jugador_app
  FROM jugadores_app WHERE auth_user_id = v_user_id AND activo = TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Completá tu perfil antes de reservar'; END IF;

  SELECT email INTO v_email FROM auth.users WHERE id = v_jugador_app.auth_user_id;

  SELECT c.club_id, c.nombre, c.tarifa_id
  INTO v_club_id, v_cancha_nombre, v_cancha_tarifa_id
  FROM canchas c WHERE c.id = p_cancha_id AND c.activa = TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cancha no disponible'; END IF;

  SELECT cl.nombre, cl.cbu_alias, cl.nombre_banco, cl.instagram, cl.config
  INTO v_club_nombre, v_cbu_alias, v_nombre_banco, v_club_instagram, v_config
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

  -- ── Seña (0222): una sola regla, compartida con la app ────────────────
  v_monto_sena := public.fn_calcular_sena(p_cancha_id, v_monto_total);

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

-- 3b. Versión que llama la app.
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
  v_sin_sena BOOLEAN;
  v_vence_en TIMESTAMPTZ;
BEGIN
  IF p_metodo_pago IS NULL OR p_metodo_pago NOT IN ('transferencia', 'mercadopago') THEN
    RAISE EXCEPTION 'Método de pago no válido.';
  END IF;

  SELECT club_id INTO v_club_id
  FROM public.canchas
  WHERE id = p_cancha_id AND activa = TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cancha no disponible'; END IF;

  PERFORM public.fn_liberar_reservas_app_vencidas(v_club_id);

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
  v_sin_sena := (v_resultado->>'monto_sena')::NUMERIC <= 0;

  IF NOT v_sin_sena THEN
    v_vence_en := NOW() + CASE WHEN p_metodo_pago = 'mercadopago'
      THEN INTERVAL '15 minutes' ELSE public.fn_plazo_comprobante(v_club_id) END;
  END IF;

  UPDATE public.reservas
  SET jugador_app_id = v_jugador_app_id,
      metodo_pago_pre_reserva = CASE WHEN v_sin_sena THEN NULL ELSE p_metodo_pago END,
      mp_estado = CASE WHEN NOT v_sin_sena AND p_metodo_pago = 'mercadopago'
        THEN 'pre_reserva' ELSE NULL END,
      mp_expira_en = v_vence_en,
      club_confirmada_en = CASE WHEN v_sin_sena THEN NOW() ELSE NULL END
  WHERE id = v_reserva_id;

  INSERT INTO public.notificaciones_club (
    club_id, usuario_id, reserva_id, tipo, titulo, mensaje, metadata, email_enviado
  )
  SELECT v_club_id, u.id, v_reserva_id, 'pre_reserva',
    CASE WHEN v_sin_sena THEN 'Nueva reserva desde la app' ELSE 'Nueva pre-reserva de jugador' END,
    CASE WHEN v_sin_sena
      THEN 'Un jugador reservó una cancha sin seña. El turno ya quedó confirmado.'
      WHEN p_metodo_pago = 'mercadopago'
      THEN 'Un jugador está por pagar la seña con Mercado Pago. Si paga, el turno se confirma solo.'
      WHEN v_vence_en IS NOT NULL
      THEN 'Un jugador eligió transferencia. Tiene 1 hora para subir el comprobante.'
      ELSE 'Un jugador eligió transferencia. Revisá la seña y confirmá el turno.'
    END,
    jsonb_build_object('metodo_pago', p_metodo_pago),
    ROW_NUMBER() OVER (ORDER BY u.id) > 1
  FROM public.usuarios u
  WHERE u.club_id = v_club_id AND u.activo = TRUE AND u.rol IN ('admin', 'vendedor');

  RETURN (v_resultado::JSONB || jsonb_build_object(
    'confirmada', v_sin_sena,
    'vence_en', v_vence_en
  ))::JSON;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_reservar_desde_app(BIGINT, DATE, TIME, INTEGER, TEXT)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_reservar_desde_app(BIGINT, DATE, TIME, INTEGER, TEXT)
  TO authenticated;

-- ── 4. Comprobante de la seña ───────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_registrar_comprobante_reserva(
  p_reserva_id BIGINT,
  p_storage_path TEXT,
  p_mime_type TEXT
)
RETURNS public.reserva_comprobantes
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_jugador_app_id UUID;
  v_reserva public.reservas;
  v_comprobante public.reserva_comprobantes;
BEGIN
  SELECT id INTO v_jugador_app_id
  FROM jugadores_app WHERE auth_user_id = auth.uid() AND activo = TRUE;
  IF v_jugador_app_id IS NULL THEN
    RAISE EXCEPTION 'No encontramos tu perfil de jugador.';
  END IF;

  -- El lock evita que la liberación automática cancele la reserva mientras
  -- se registra el comprobante.
  SELECT * INTO v_reserva
  FROM reservas
  WHERE id = p_reserva_id AND jugador_app_id = v_jugador_app_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Reserva no encontrada.'; END IF;
  IF v_reserva.estado = 'cancelada' THEN
    RAISE EXCEPTION 'El plazo venció y el horario fue liberado. Si ya transferiste, comunicate con el club.';
  END IF;
  IF v_reserva.club_confirmada_en IS NOT NULL OR v_reserva.estado <> 'pendiente' THEN
    RAISE EXCEPTION 'Esta reserva ya está confirmada.';
  END IF;
  IF v_reserva.metodo_pago_pre_reserva IS DISTINCT FROM 'transferencia' THEN
    RAISE EXCEPTION 'Esta reserva se paga con Mercado Pago, no necesita comprobante.';
  END IF;

  IF NOT starts_with(p_storage_path, auth.uid()::TEXT || '/' || p_reserva_id || '/')
     OR NOT EXISTS (
       SELECT 1 FROM storage.objects o
       WHERE o.bucket_id = 'comprobantes-pagos' AND o.name = p_storage_path
     ) THEN
    RAISE EXCEPTION 'No encontramos el archivo del comprobante.';
  END IF;

  INSERT INTO reserva_comprobantes (
    club_id, reserva_id, jugador_app_id, storage_path, mime_type
  ) VALUES (
    v_reserva.club_id, p_reserva_id, v_jugador_app_id, p_storage_path, p_mime_type
  ) RETURNING * INTO v_comprobante;

  -- Con comprobante ya no vence: espera la revisión del club.
  UPDATE reservas SET mp_expira_en = NULL WHERE id = p_reserva_id;

  INSERT INTO notificaciones_club (
    club_id, usuario_id, reserva_id, tipo, titulo, mensaje, metadata, email_enviado
  )
  SELECT v_reserva.club_id, u.id, p_reserva_id, 'pre_reserva',
    'Comprobante recibido',
    'Un jugador subió el comprobante de la seña. Revisalo en Reservas MatchGo y confirmá el turno.',
    jsonb_build_object('comprobante_id', v_comprobante.id),
    ROW_NUMBER() OVER (ORDER BY u.id) > 1
  FROM usuarios u
  WHERE u.club_id = v_reserva.club_id AND u.activo = TRUE AND u.rol IN ('admin', 'vendedor');

  RETURN v_comprobante;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_registrar_comprobante_reserva(BIGINT, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_registrar_comprobante_reserva(BIGINT, TEXT, TEXT)
  TO authenticated;

-- Los comprobantes dejan de ser públicos: los ven su dueño y el club, este
-- último con la misma ventana de 24 hs de 0201 (la aplica la RLS de la tabla).
UPDATE storage.buckets SET public = FALSE WHERE id = 'comprobantes-pagos';

DROP POLICY IF EXISTS "comprobantes_public_read" ON storage.objects;
DROP POLICY IF EXISTS "comprobantes_read_dueno_o_club" ON storage.objects;
CREATE POLICY "comprobantes_read_dueno_o_club"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'comprobantes-pagos'
    AND (
      (storage.foldername(name))[1] = auth.uid()::TEXT
      OR EXISTS (
        SELECT 1 FROM public.reserva_comprobantes rc
        WHERE rc.storage_path = storage.objects.name
          AND rc.club_id = public.current_club_id()
      )
    )
  );

-- ── 5. Pago de Mercado Pago validado = turno confirmado ─────────────────────
-- Idéntica a 0152 salvo: mp_estado 'confirmada', club_confirmada_en y textos.
CREATE OR REPLACE FUNCTION public.fn_registrar_pago_mp_reserva(
  p_reserva_id BIGINT,
  p_payment_id TEXT,
  p_monto DECIMAL(12,2)
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_reserva public.reservas;
  v_pago_id BIGINT;
  v_titular_id BIGINT;
  v_cuenta_id BIGINT;
  v_estado_pago TEXT;
  v_tardio BOOLEAN;
  v_expirada BOOLEAN;
BEGIN
  IF auth.role() <> 'service_role' THEN
    RAISE EXCEPTION 'Solo el servidor de pagos puede registrar pagos de Mercado Pago.';
  END IF;
  IF p_payment_id IS NULL OR p_payment_id = '' OR p_monto IS NULL OR p_monto <= 0 THEN
    RAISE EXCEPTION 'Datos de pago inválidos.';
  END IF;

  SELECT * INTO v_reserva
  FROM public.reservas
  WHERE id = p_reserva_id
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Reserva no encontrada.'; END IF;
  IF v_reserva.metodo_pago_pre_reserva IS DISTINCT FROM 'mercadopago' THEN
    RAISE EXCEPTION 'Esta reserva no corresponde a un pago de Mercado Pago.';
  END IF;

  SELECT id INTO v_pago_id
  FROM public.reserva_pagos
  WHERE mercadopago_payment_id = p_payment_id;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'reserva_id', p_reserva_id,
      'estado', v_reserva.mp_estado,
      'payment_id', p_payment_id,
      'idempotente', TRUE
    );
  END IF;

  IF ABS(p_monto - v_reserva.monto_sena) > 0.01 THEN
    RAISE EXCEPTION 'El monto aprobado no coincide con la seña de la reserva.';
  END IF;

  v_tardio := v_reserva.estado = 'cancelada'
    OR v_reserva.mp_estado <> 'pre_reserva'
    OR v_reserva.mp_expira_en IS NULL
    OR v_reserva.mp_expira_en <= NOW();
  v_expirada := v_reserva.estado = 'pendiente'
    AND v_reserva.mp_estado = 'pre_reserva'
    AND (v_reserva.mp_expira_en IS NULL OR v_reserva.mp_expira_en <= NOW());

  SELECT rj.id INTO v_titular_id
  FROM public.reserva_jugadores rj
  WHERE rj.reserva_id = p_reserva_id AND rj.es_titular = TRUE
  LIMIT 1;

  SELECT mcd.cuenta_id INTO v_cuenta_id
  FROM public.medio_cuenta_default mcd
  WHERE mcd.club_id = v_reserva.club_id AND mcd.medio_pago = 'mp';

  INSERT INTO public.reserva_pagos (
    club_id, reserva_id, monto, medio_pago, tipo, jugador_id,
    reserva_jugador_id, monto_alquiler, monto_consumo, usuario_id,
    observaciones, cuenta_id, mercadopago_payment_id
  ) VALUES (
    v_reserva.club_id, p_reserva_id, p_monto, 'mp', 'sena',
    v_reserva.jugador_id, v_titular_id, p_monto, 0, NULL,
    'Seña acreditada por Mercado Pago (' || p_payment_id || ')',
    v_cuenta_id, p_payment_id
  ) RETURNING id INTO v_pago_id;

  v_estado_pago := CASE WHEN v_tardio THEN 'pago_tardio' ELSE 'confirmada' END;

  UPDATE public.reservas
  SET monto_pagado = monto_pagado + p_monto,
      monto_sena = p_monto,
      mp_estado = v_estado_pago,
      estado = CASE
        WHEN v_expirada THEN 'cancelada'
        WHEN v_tardio THEN estado
        ELSE 'senada'
      END,
      mp_expira_en = CASE WHEN v_expirada THEN mp_expira_en ELSE NULL END,
      -- 0222: el pago validado confirma el turno. Un pago tardío NO confirma.
      club_confirmada_en = CASE WHEN v_tardio THEN club_confirmada_en ELSE NOW() END,
      observaciones = concat_ws(E'\n', NULLIF(observaciones, ''),
        'Pago Mercado Pago #' || p_payment_id || CASE WHEN v_tardio THEN ' pendiente de resolución del club.' ELSE '.' END)
  WHERE id = p_reserva_id;

  INSERT INTO public.notificaciones_club (
    club_id, usuario_id, reserva_id, tipo, titulo, mensaje, metadata, email_enviado
  )
  SELECT v_reserva.club_id, u.id, p_reserva_id,
    CASE WHEN v_tardio THEN 'pago_mp_tardio' ELSE 'pago_mp_acreditado' END,
    CASE WHEN v_tardio THEN 'Pago MP recibido fuera de término' ELSE 'Seña acreditada por Mercado Pago' END,
    CASE WHEN v_tardio
      THEN 'El pago llegó luego del vencimiento. Revisá la reserva antes de resolverla.'
      ELSE 'La seña se acreditó y el turno quedó confirmado. No tenés que hacer nada.'
    END,
    jsonb_build_object('payment_id', p_payment_id, 'monto', p_monto, 'pago_tardio', v_tardio),
    ROW_NUMBER() OVER (ORDER BY u.id) > 1
  FROM public.usuarios u
  WHERE u.club_id = v_reserva.club_id AND u.activo = TRUE AND u.rol IN ('admin', 'vendedor');

  IF v_reserva.jugador_app_id IS NOT NULL THEN
    INSERT INTO public.notificaciones (
      jugador_app_id, titulo, mensaje, leido, fecha, tipo, metadata, club_id, link
    ) VALUES (
      v_reserva.jugador_app_id,
      CASE WHEN v_tardio THEN 'Pago recibido, pendiente de revisión' ELSE 'Turno confirmado' END,
      CASE WHEN v_tardio
        THEN 'El pago llegó luego del vencimiento. El club revisará cómo resolver la reserva.'
        ELSE 'Recibimos tu seña y tu cancha ya está confirmada. ¡Te esperamos!'
      END,
      FALSE, NOW(),
      CASE WHEN v_tardio THEN 'reserva_pago_recibido' ELSE 'reserva_confirmada' END,
      jsonb_build_object('reserva_id', p_reserva_id, 'payment_id', p_payment_id, 'pago_tardio', v_tardio),
      v_reserva.club_id, '/player/partidos'
    );
  END IF;

  RETURN jsonb_build_object(
    'reserva_id', p_reserva_id,
    'estado', v_estado_pago,
    'payment_id', p_payment_id,
    'pago_id', v_pago_id,
    'idempotente', FALSE
  );
END;
$$;

REVOKE ALL ON FUNCTION public.fn_registrar_pago_mp_reserva(BIGINT, TEXT, DECIMAL)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_registrar_pago_mp_reserva(BIGINT, TEXT, DECIMAL)
  TO service_role;

-- ── 6. Liberación automática cada minuto ────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS pg_cron;
SELECT cron.schedule(
  'matchgo-liberar-reservas-app',
  '* * * * *',
  'SELECT public.fn_liberar_reservas_app_vencidas()'
);

COMMIT;
