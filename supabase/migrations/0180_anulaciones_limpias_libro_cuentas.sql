-- ============================================================================
-- 0180_anulaciones_limpias_libro_cuentas.sql
-- ============================================================================
-- Regla general que esta migración garantiza: NINGÚN cobro/pago anulado
-- o cancelado deja rastro en el libro de cuentas (v_movimientos_cuenta /
-- v_movimientos_cuenta_detalle) ni aparece duplicado en Transferencias.
-- El arqueo físico del turno sigue registrando la devolución de plata
-- (ajustes con impacta_cuenta=FALSE, migración 0179).
--
-- PREREQUISITO: migración 0179 aplicada (caja_movimientos_manuales.
-- impacta_cuenta y vistas de tesorería ya corregidas).
--
-- Problema: fn_cancelar_reserva (0138) conservaba TODOS los reserva_pagos
-- de la reserva cancelada "como ingreso de Canchas". En la práctica el
-- club anula el turno, devuelve/re-cobra y vuelve a agendar → los cobros
-- viejos seguían vivos en reserva_pagos → aparecían duplicados en
-- Transferencias, Movimientos de cuenta y el EERR (números inflados).
--
-- Regla de negocio confirmada con el dueño:
--   Al cancelar un turno → SE CONSERVA la seña (tipo='sena', penalidad)
--   y se ANULAN el resto de los cobros (tipo='pago'/'reembolso'), con la
--   misma mecánica de integridad que fn_eliminar_pago_reserva:
--     - snapshot en reserva_pagos_correcciones,
--     - si el cobro era efectivo de una caja YA CERRADA → ajuste_negativo
--       en la caja abierta actual (impacta_cuenta=FALSE, solo arqueo),
--     - DELETE del pago (sale del libro mayor y de transferencias),
--     - recálculo de cuota_fija por jugador.
--
-- Además: backfill para reservas YA canceladas con pagos no-seña vivos
-- (ej. Signo reserva 28046 con $54.500) → snapshot + DELETE, y recálculo
-- de monto_pagado/monto_sena/cuota_fija. Los arqueos históricos no se
-- tocan (ya cerrados); el ajuste de caja solo aplica a anulaciones
-- NUEVAS (una anulación retroactiva no puede saber en qué caja física
-- estaba la plata hoy).
--
-- 3. fn_anular_pago_cuota (0058 + DEFINER de 0168): en el Caso 3
--    (efectivo + caja cerrada) antes CONSERVABA gasto_cuotas.cuenta_id y
--    generaba un ajuste_positivo que pegaba en la cuenta → el egreso y el
--    contramovimiento quedaban como DOS líneas en el libro (neto 0 pero
--    "salía duplicado"). Ahora el ajuste es solo para arqueo
--    (impacta_cuenta=FALSE) y la cuota pierde cuenta_id siempre → la
--    anulación desaparece limpia del libro de cuentas, igual que el
--    resto de las anulaciones.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. fn_cancelar_reserva — conserva seña, anula el resto de los cobros
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_cancelar_reserva(p_reserva_id BIGINT)
RETURNS reservas
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_rol TEXT;
  v_reserva reservas;
  v_pago reserva_pagos;
  v_turno_caja turnos_caja;
  v_caja_cerrada BOOLEAN;
  v_entro_al_cajon BOOLEAN;
  v_caja_abierta BIGINT;
  v_monto_pagado NUMERIC(12,2);
  v_monto_sena NUMERIC(12,2);
  v_total_persona NUMERIC(12,2);
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();
  v_rol := current_user_rol();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  SELECT * INTO v_reserva
  FROM reservas
  WHERE id = p_reserva_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La reserva no existe o no pertenece a tu club.';
  END IF;

  IF v_reserva.estado = 'cancelada' THEN
    RAISE EXCEPTION 'El turno ya está cancelado.';
  END IF;

  IF v_reserva.cerrado_en IS NOT NULL THEN
    RAISE EXCEPTION 'No se puede cancelar un turno cerrado.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM reserva_consumos WHERE reserva_id = p_reserva_id
  ) THEN
    RAISE EXCEPTION
      'El turno tiene consumos cargados; no se puede cancelar.';
  END IF;

  -- 0180: anular todos los cobros que NO sean seña. La seña queda como
  -- penalidad/ingreso del club.
  FOR v_pago IN
    SELECT *
    FROM reserva_pagos
    WHERE reserva_id = p_reserva_id
      AND club_id = v_club_id
      AND tipo <> 'sena'
    ORDER BY id
  LOOP
    -- ¿El cobro entró a una caja que ya está cerrada?
    v_caja_cerrada := FALSE;
    IF v_pago.turno_caja_id IS NOT NULL THEN
      SELECT * INTO v_turno_caja
      FROM turnos_caja
      WHERE id = v_pago.turno_caja_id;
      IF FOUND AND v_turno_caja.cerrada_en IS NOT NULL THEN
        v_caja_cerrada := TRUE;
      END IF;
    END IF;

    -- ¿La plata entró al cajón físico? (cuenta es_caja_fisica, o cuenta
    -- NULL + medio efectivo para datos viejos — mismo criterio que
    -- fn_eliminar_pago_reserva / fn_anular_venta)
    SELECT EXISTS (
      SELECT 1 FROM cuentas c
      WHERE c.id = v_pago.cuenta_id
        AND c.club_id = v_club_id
        AND c.es_caja_fisica = TRUE
    ) INTO v_entro_al_cajon;
    IF NOT v_entro_al_cajon AND v_pago.cuenta_id IS NULL
       AND v_pago.medio_pago = 'efectivo' THEN
      v_entro_al_cajon := TRUE;
    END IF;

    -- 0180: snapshot de auditoría SIEMPRE (seguimiento de todo lo que se
    -- anula, no solo lo que toca caja cerrada).
    INSERT INTO public.reserva_pagos_correcciones (
      club_id, reserva_id, reserva_pago_id, motivo, snapshot_pago,
      monto, medio_pago, turno_caja_id, usuario_id
    ) VALUES (
      v_club_id, p_reserva_id, v_pago.id,
      'Anulación por cancelación de turno #' || p_reserva_id,
      to_jsonb(v_pago),
      v_pago.monto, v_pago.medio_pago, v_pago.turno_caja_id, v_usuario_id
    );

    IF v_caja_cerrada THEN
      -- Mismo gate que fn_eliminar_pago_reserva: corregir un cobro de una
      -- caja ya cerrada requiere admin (genera ajuste en la caja de hoy).
      IF v_rol <> 'admin' THEN
        RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede corregirlo al cancelar el turno.';
      END IF;

      -- Si la plata entró al cajón, el ajuste negativo va a la caja
      -- ABIERTA actual (la caja original ya está cerrada).
      -- impacta_cuenta=FALSE (0179): el pago se borra del libro mayor;
      -- el ajuste es solo para el arqueo de hoy.
      IF v_entro_al_cajon THEN
        v_caja_abierta := current_club_caja_abierta();
        IF v_caja_abierta IS NULL THEN
          RAISE EXCEPTION
            'No hay caja abierta para registrar la devolución del cobro. Abrí caja antes de cancelar el turno.';
        END IF;
        INSERT INTO public.caja_movimientos_manuales (
          club_id, turno_caja_id, tipo, monto, concepto, observaciones,
          usuario_id, impacta_cuenta
        ) VALUES (
          v_club_id, v_caja_abierta, 'ajuste_negativo', v_pago.monto,
          'Corrección de cobro (reserva #' || p_reserva_id || ')',
          'Anulación por cancelación de turno #' || p_reserva_id,
          v_usuario_id, FALSE
        );
      END IF;
    END IF;

    DELETE FROM reserva_pagos WHERE id = v_pago.id;

    -- Recalcular cuota_fija del jugador (misma regla que
    -- fn_eliminar_pago_reserva).
    IF v_pago.reserva_jugador_id IS NOT NULL THEN
      SELECT COALESCE(SUM(monto), 0) INTO v_total_persona
      FROM reserva_pagos
      WHERE reserva_jugador_id = v_pago.reserva_jugador_id;

      IF v_total_persona = 0 THEN
        UPDATE reserva_jugadores SET cuota_fija = NULL
        WHERE id = v_pago.reserva_jugador_id;
      ELSE
        UPDATE reserva_jugadores SET cuota_fija = v_total_persona
        WHERE id = v_pago.reserva_jugador_id
          AND cuota_fija IS NOT NULL
          AND cuota_fija > v_total_persona;
      END IF;
    END IF;
  END LOOP;

  -- Recalcular montos de la reserva (solo quedan las señas).
  SELECT
    COALESCE(SUM(monto_alquiler), 0),
    COALESCE(SUM(CASE WHEN tipo = 'sena' THEN monto ELSE 0 END), 0)
  INTO v_monto_pagado, v_monto_sena
  FROM reserva_pagos
  WHERE reserva_id = p_reserva_id;

  UPDATE reservas
  SET
    monto_pagado = LEAST(v_reserva.monto_total, v_monto_pagado),
    monto_sena = v_monto_sena,
    estado = 'cancelada'
  WHERE id = p_reserva_id
  RETURNING * INTO v_reserva;

  RETURN v_reserva;
END;
$$;

COMMENT ON FUNCTION public.fn_cancelar_reserva(BIGINT) IS
  'Cancela reservas no cerradas y sin consumos. 0180: conserva SOLO las
   señas (penalidad) y anula el resto de los cobros con la misma
   mecánica de caja cerrada que fn_eliminar_pago_reserva. Todo cobro
   anulado queda en reserva_pagos_correcciones (seguimiento).';

-- ----------------------------------------------------------------------------
-- 1b. fn_eliminar_pago_reserva — versión 0174 + impacta_cuenta=FALSE (0179)
--     + snapshot de auditoría SIEMPRE (0180: antes solo si la caja estaba
--     cerrada; ahora todo cobro eliminado queda registrado).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_eliminar_pago_reserva(
  p_pago_id BIGINT,
  p_motivo TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pago reserva_pagos;
  v_reserva reservas;
  v_rol TEXT := current_user_rol();
  v_caja_cerrada BOOLEAN := FALSE;
  v_turno_caja turnos_caja;
  v_caja_abierta BIGINT;
  v_nuevo_monto_pagado DECIMAL(12,2) := 0;
  v_nuevo_monto_sena DECIMAL(12,2) := 0;
  v_nuevo_estado VARCHAR(20);
  v_total_pagado_persona DECIMAL(12,2) := 0;
  v_entro_al_cajon BOOLEAN := FALSE;
BEGIN
  IF v_rol NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para eliminar pagos de reservas.';
  END IF;

  SELECT * INTO v_pago
  FROM reserva_pagos
  WHERE id = p_pago_id AND club_id = current_club_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El pago no existe o no pertenece a tu club.';
  END IF;

  SELECT * INTO v_reserva
  FROM reservas
  WHERE id = v_pago.reserva_id AND club_id = current_club_id();

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La reserva asociada al pago no existe o no pertenece a tu club.';
  END IF;

  IF v_reserva.estado = 'cerrada' THEN
    RAISE EXCEPTION 'No se pueden eliminar pagos de un turno que ya ha sido cerrado.';
  END IF;

  -- ¿El cobro entró a una caja que ya está cerrada?
  IF v_pago.turno_caja_id IS NOT NULL THEN
    SELECT * INTO v_turno_caja
    FROM turnos_caja
    WHERE id = v_pago.turno_caja_id;
    IF FOUND AND v_turno_caja.cerrada_en IS NOT NULL THEN
      v_caja_cerrada := TRUE;
    END IF;
  END IF;

  -- ¿La plata de este cobro entró al cajón físico? El arqueo cuenta por
  -- CUENTA (es_caja_fisica), no por medio_pago — mismo criterio que
  -- fn_anular_venta. Fallback: cuenta NULL + medio efectivo (datos viejos).
  SELECT EXISTS (
    SELECT 1 FROM cuentas c
    WHERE c.id = v_pago.cuenta_id
      AND c.club_id = current_club_id()
      AND c.es_caja_fisica = TRUE
  ) INTO v_entro_al_cajon;
  IF NOT v_entro_al_cajon AND v_pago.cuenta_id IS NULL
     AND v_pago.medio_pago = 'efectivo' THEN
    v_entro_al_cajon := TRUE;
  END IF;

  -- 0180: snapshot de auditoría SIEMPRE (seguimiento de todo cobro
  -- eliminado, no solo los de caja cerrada).
  INSERT INTO public.reserva_pagos_correcciones (
    club_id, reserva_id, reserva_pago_id, motivo, snapshot_pago,
    monto, medio_pago, turno_caja_id, usuario_id
  ) VALUES (
    current_club_id(), v_reserva.id, v_pago.id,
    COALESCE(NULLIF(BTRIM(p_motivo), ''), 'Eliminación de cobro'),
    to_jsonb(v_pago),
    v_pago.monto, v_pago.medio_pago, v_pago.turno_caja_id, auth.uid()
  );

  IF v_caja_cerrada THEN
    IF v_rol <> 'admin' THEN
      RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede corregirlo, indicando el motivo.';
    END IF;
    IF NULLIF(BTRIM(p_motivo), '') IS NULL THEN
      RAISE EXCEPTION 'Indicá el motivo de la corrección.';
    END IF;

    -- Si la plata entró al cajón, el ajuste negativo va a la caja ABIERTA
    -- actual para que no quede atribuida a una caja que no la recibió.
    -- 0179: impacta_cuenta=FALSE — el reserva_pago se borra del libro
    -- mayor; el ajuste es solo para el arqueo de hoy (evita doble resta).
    IF v_entro_al_cajon THEN
      v_caja_abierta := current_club_caja_abierta();
      IF v_caja_abierta IS NULL THEN
        RAISE EXCEPTION 'No hay caja abierta para registrar la corrección del cobro.';
      END IF;
      INSERT INTO public.caja_movimientos_manuales (
        club_id, turno_caja_id, tipo, monto, concepto, observaciones, usuario_id,
        impacta_cuenta
      ) VALUES (
        current_club_id(), v_caja_abierta, 'ajuste_negativo', v_pago.monto,
        'Corrección de cobro (reserva #' || v_reserva.id || ')',
        BTRIM(p_motivo), auth.uid(), FALSE
      );
    END IF;
  END IF;

  DELETE FROM reserva_pagos
  WHERE id = p_pago_id;

  SELECT
    COALESCE(SUM(monto_alquiler), 0),
    COALESCE(SUM(CASE WHEN tipo = 'sena' THEN monto ELSE 0 END), 0)
  INTO v_nuevo_monto_pagado, v_nuevo_monto_sena
  FROM reserva_pagos
  WHERE reserva_id = v_reserva.id;

  IF v_reserva.estado NOT IN ('cancelada', 'cerrada', 'jugada') THEN
    IF v_nuevo_monto_pagado >= v_reserva.monto_total AND v_reserva.monto_total > 0 THEN
      v_nuevo_estado := 'pagada';
    ELSIF v_nuevo_monto_pagado > 0 THEN
      v_nuevo_estado := 'senada';
    ELSE
      v_nuevo_estado := 'pendiente';
    END IF;
  ELSE
    v_nuevo_estado := v_reserva.estado;
  END IF;

  UPDATE reservas
  SET
    monto_pagado = LEAST(v_reserva.monto_total, v_nuevo_monto_pagado),
    monto_sena = v_nuevo_monto_sena,
    estado = v_nuevo_estado
  WHERE id = v_reserva.id;

  IF v_pago.reserva_jugador_id IS NOT NULL THEN
    SELECT COALESCE(SUM(monto), 0) INTO v_total_pagado_persona
    FROM reserva_pagos
    WHERE reserva_jugador_id = v_pago.reserva_jugador_id;

    IF v_total_pagado_persona = 0 THEN
      UPDATE reserva_jugadores
      SET cuota_fija = NULL
      WHERE id = v_pago.reserva_jugador_id;
    ELSE
      UPDATE reserva_jugadores
      SET cuota_fija = v_total_pagado_persona
      WHERE id = v_pago.reserva_jugador_id
        AND cuota_fija IS NOT NULL
        AND cuota_fija > v_total_pagado_persona;
    END IF;
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_eliminar_pago_reserva(BIGINT, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 1c. fn_borrar_cobro_clase — versión 0174 + impacta_cuenta=FALSE (0179)
--     + snapshot de auditoría SIEMPRE (0180).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_borrar_cobro_clase(
  p_cobro_id BIGINT,
  p_motivo TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := current_club_id();
  v_rol TEXT := current_user_rol();
  v_cobro clase_cobros%ROWTYPE;
  v_caja_cerrada BOOLEAN := FALSE;
  v_turno_caja turnos_caja;
  v_caja_abierta BIGINT;
  v_entro_al_cajon BOOLEAN := FALSE;
  v_total_clase NUMERIC(12,2);
  v_total_cobrado NUMERIC(12,2);
  v_saldo_a_distribuir NUMERIC(12,2);
  v_cantidad_alumnos INTEGER;
  v_alumno RECORD;
  v_cuota_base NUMERIC(12,2);
  v_centavos_extra INTEGER;
  v_indice INTEGER := 0;
BEGIN
  IF v_rol NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para eliminar cobros de clases.';
  END IF;

  SELECT * INTO v_cobro
  FROM clase_cobros
  WHERE id = p_cobro_id
    AND club_id = v_club_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El cobro no existe o no pertenece a tu club.';
  END IF;

  -- ¿El cobro entró a una caja que ya está cerrada?
  IF v_cobro.turno_caja_id IS NOT NULL THEN
    SELECT * INTO v_turno_caja
    FROM turnos_caja
    WHERE id = v_cobro.turno_caja_id;
    IF FOUND AND v_turno_caja.cerrada_en IS NOT NULL THEN
      v_caja_cerrada := TRUE;
    END IF;
  END IF;

  -- ¿La plata entró al cajón físico? (cuenta es_caja_fisica, o cuenta NULL
  -- + medio efectivo para datos viejos — mismo criterio que fn_anular_venta)
  SELECT EXISTS (
    SELECT 1 FROM cuentas c
    WHERE c.id = v_cobro.cuenta_id
      AND c.club_id = v_club_id
      AND c.es_caja_fisica = TRUE
  ) INTO v_entro_al_cajon;
  IF NOT v_entro_al_cajon AND v_cobro.cuenta_id IS NULL
     AND v_cobro.medio_pago = 'efectivo' THEN
    v_entro_al_cajon := TRUE;
  END IF;

  -- 0180: snapshot de auditoría SIEMPRE.
  INSERT INTO public.clase_cobros_correcciones (
    club_id, clase_id, clase_cobro_id, fecha, motivo, snapshot_cobro,
    monto, medio_pago, cuenta_id, turno_caja_id, usuario_id
  ) VALUES (
    v_club_id, v_cobro.clase_id, v_cobro.id, v_cobro.fecha,
    COALESCE(NULLIF(BTRIM(p_motivo), ''), 'Eliminación de cobro de clase'),
    to_jsonb(v_cobro),
    v_cobro.monto, v_cobro.medio_pago, v_cobro.cuenta_id,
    v_cobro.turno_caja_id, auth.uid()
  );

  IF v_caja_cerrada THEN
    IF v_rol <> 'admin' THEN
      RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede corregirlo, indicando el motivo.';
    END IF;
    IF NULLIF(BTRIM(p_motivo), '') IS NULL THEN
      RAISE EXCEPTION 'Indicá el motivo de la corrección.';
    END IF;

    -- Si la plata entró al cajón, el ajuste negativo va a la caja ABIERTA
    -- actual (la caja original ya está cerrada y no se puede tocar).
    -- 0179: impacta_cuenta=FALSE — el clase_cobro se borra del libro
    -- mayor; el ajuste es solo para el arqueo de hoy (evita doble resta).
    IF v_entro_al_cajon THEN
      v_caja_abierta := current_club_caja_abierta();
      IF v_caja_abierta IS NULL THEN
        RAISE EXCEPTION 'No hay caja abierta para registrar la corrección del cobro.';
      END IF;
      INSERT INTO public.caja_movimientos_manuales (
        club_id, turno_caja_id, tipo, monto, concepto, observaciones, usuario_id,
        impacta_cuenta
      ) VALUES (
        v_club_id, v_caja_abierta, 'ajuste_negativo', v_cobro.monto,
        'Corrección de cobro de clase (clase #' || v_cobro.clase_id || ')',
        BTRIM(p_motivo), auth.uid(), FALSE
      );
    END IF;
  END IF;

  PERFORM 1
  FROM clases
  WHERE id = v_cobro.clase_id
    AND club_id = v_club_id
  FOR UPDATE;

  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      v_club_id::TEXT || ':' || v_cobro.clase_id::TEXT || ':' || v_cobro.fecha::TEXT,
      0
    )
  );

  DELETE FROM clase_cobros
  WHERE id = p_cobro_id
    AND club_id = v_club_id;

  -- Recalcular cuotas de alumnos (idéntico a la 0140).
  v_total_clase := fn_total_clase_ocurrencia(v_cobro.clase_id, v_cobro.fecha);

  SELECT COALESCE(SUM(
    CASE
      WHEN clase_alumno_id IS NOT NULL THEN COALESCE(monto_clase, 0)
      WHEN COALESCE(monto_clase, 0) > 0
        OR COALESCE(monto_consumo, 0) > 0
        THEN COALESCE(monto_clase, 0)
      ELSE COALESCE(monto, 0)
    END
  ), 0)::NUMERIC(12,2)
  INTO v_total_cobrado
  FROM clase_cobros
  WHERE club_id = v_club_id
    AND clase_id = v_cobro.clase_id
    AND fecha = v_cobro.fecha;

  v_saldo_a_distribuir := GREATEST(v_total_clase - v_total_cobrado, 0);

  SELECT COUNT(*)::INTEGER
  INTO v_cantidad_alumnos
  FROM clase_ocurrencia_alumnos
  WHERE club_id = v_club_id
    AND clase_id = v_cobro.clase_id
    AND fecha = v_cobro.fecha;

  IF v_cantidad_alumnos > 0 THEN
    v_cuota_base := TRUNC(v_saldo_a_distribuir / v_cantidad_alumnos, 2);
    v_centavos_extra := ROUND(
      (v_saldo_a_distribuir - v_cuota_base * v_cantidad_alumnos) * 100
    )::INTEGER;

    FOR v_alumno IN
      SELECT
        a.id,
        COALESCE(SUM(c.monto_clase), 0)::NUMERIC(12,2) AS monto_pagado
      FROM clase_ocurrencia_alumnos a
      LEFT JOIN clase_cobros c
        ON c.clase_alumno_id = a.id
       AND c.club_id = a.club_id
      WHERE a.club_id = v_club_id
        AND a.clase_id = v_cobro.clase_id
        AND a.fecha = v_cobro.fecha
      GROUP BY a.id
      ORDER BY a.id
    LOOP
      v_indice := v_indice + 1;
      UPDATE clase_ocurrencia_alumnos
      SET monto_clase = v_alumno.monto_pagado + v_cuota_base
        + CASE WHEN v_indice <= v_centavos_extra THEN 0.01 ELSE 0 END
      WHERE id = v_alumno.id
        AND club_id = v_club_id;
    END LOOP;
  END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_borrar_cobro_clase(BIGINT, TEXT)
  TO authenticated;

-- ----------------------------------------------------------------------------
-- 2. Backfill: reservas YA canceladas con pagos no-seña vivos.
--    Snapshot en reserva_pagos_correcciones + DELETE. Sin ajuste de caja
--    (los arqueos ya están cerrados; el ajuste no puede reconstruir en
--    qué caja física estaba la plata hoy).
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  v_pago RECORD;
  v_rj_id BIGINT;
  v_total NUMERIC(12,2);
BEGIN
  FOR v_pago IN
    SELECT rp.*
    FROM reserva_pagos rp
    JOIN reservas r ON r.id = rp.reserva_id
    WHERE r.estado = 'cancelada'
      AND rp.tipo <> 'sena'
    ORDER BY rp.id
  LOOP
    INSERT INTO public.reserva_pagos_correcciones (
      club_id, reserva_id, reserva_pago_id, motivo, snapshot_pago,
      monto, medio_pago, turno_caja_id, usuario_id
    ) VALUES (
      v_pago.club_id, v_pago.reserva_id, v_pago.id,
      'Anulación por cancelación de turno (backfill 0180)',
      to_jsonb(v_pago),
      v_pago.monto, v_pago.medio_pago, v_pago.turno_caja_id, v_pago.usuario_id
    );

    DELETE FROM reserva_pagos WHERE id = v_pago.id;
  END LOOP;

  -- Recalcular cuota_fija de los jugadores afectados (misma regla que
  -- fn_eliminar_pago_reserva: 0 → NULL; si quedó por encima de lo pagado
  -- → baja al total pagado). El reserva_jugador_id se recupera del
  -- snapshot guardado en la corrección.
  FOR v_rj_id IN
    SELECT DISTINCT (snapshot_pago->>'reserva_jugador_id')::bigint
    FROM reserva_pagos_correcciones
    WHERE motivo = 'Anulación por cancelación de turno (backfill 0180)'
      AND snapshot_pago->>'reserva_jugador_id' IS NOT NULL
  LOOP
    SELECT COALESCE(SUM(monto), 0) INTO v_total
    FROM reserva_pagos
    WHERE reserva_jugador_id = v_rj_id;

    IF v_total = 0 THEN
      UPDATE reserva_jugadores SET cuota_fija = NULL WHERE id = v_rj_id;
    ELSE
      UPDATE reserva_jugadores SET cuota_fija = v_total
      WHERE id = v_rj_id
        AND cuota_fija IS NOT NULL
        AND cuota_fija > v_total;
    END IF;
  END LOOP;
END $$;

-- Recalcular monto_pagado / monto_sena de las reservas canceladas
-- (ahora solo reflejan las señas conservadas).
UPDATE reservas r
SET
  monto_pagado = LEAST(
    r.monto_total,
    COALESCE((
      SELECT SUM(rp.monto_alquiler)
      FROM reserva_pagos rp
      WHERE rp.reserva_id = r.id
    ), 0)
  ),
  monto_sena = COALESCE((
    SELECT SUM(rp.monto)
    FROM reserva_pagos rp
    WHERE rp.reserva_id = r.id AND rp.tipo = 'sena'
  ), 0)
WHERE r.estado = 'cancelada';

-- ----------------------------------------------------------------------------
-- 3. fn_anular_pago_cuota — cuerpo de 0058 (+SECURITY DEFINER de 0168)
--    con dos cambios del Caso 3 (efectivo + caja cerrada):
--      a) el ajuste_positivo se marca impacta_cuenta=FALSE (solo arqueo),
--      b) la cuota pierde cuenta_id SIEMPRE (antes se conservaba en el
--         Caso 3 para que el egreso + ajuste netearan en la cuenta —
--         ahora ambos quedan fuera del libro → neto "nunca existió").
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_anular_pago_cuota(
  p_cuota_id BIGINT,
  p_motivo_tipo VARCHAR,
  p_motivo_detalle TEXT DEFAULT NULL
)
RETURNS anulaciones
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_rol VARCHAR;
  v_cuota gasto_cuotas;
  v_motivo_detalle TEXT;
  v_es_efectivo BOOLEAN;
  v_caja_cerrada_en TIMESTAMPTZ;
  v_caja_original_cerrada BOOLEAN;
  v_caja_hoy BIGINT;
  v_mov_id BIGINT := NULL;
  v_concepto VARCHAR;
  v_anulacion anulaciones;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  v_rol := current_user_rol();
  IF v_rol NOT IN ('admin','vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para anular pagos.';
  END IF;

  IF p_motivo_tipo IS NULL OR p_motivo_tipo NOT IN (
    'error_monto','error_carga_duplicado','error_medio_pago','devolucion_proveedor','otro'
  ) THEN
    RAISE EXCEPTION 'Motivo de anulación inválido.';
  END IF;

  v_motivo_detalle := NULLIF(TRIM(COALESCE(p_motivo_detalle, '')), '');
  IF p_motivo_tipo = 'otro' AND v_motivo_detalle IS NULL THEN
    RAISE EXCEPTION 'Si el motivo es "otro", contá brevemente qué pasó en el detalle.';
  END IF;

  -- ── Lock + validación de la cuota ─────────────────────────────────
  SELECT * INTO v_cuota
  FROM gasto_cuotas
  WHERE id = p_cuota_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La cuota no existe o no pertenece a tu club.';
  END IF;
  IF v_cuota.fecha_pago IS NULL THEN
    RAISE EXCEPTION 'Esta cuota no está pagada — no hay pago para anular.';
  END IF;

  -- ── Determinar el escenario de caja ───────────────────────────────
  v_es_efectivo := (v_cuota.medio_pago = 'efectivo');

  IF v_es_efectivo THEN
    SELECT cerrada_en INTO v_caja_cerrada_en
    FROM turnos_caja
    WHERE id = v_cuota.turno_caja_id AND club_id = v_club_id;
    v_caja_original_cerrada := (v_caja_cerrada_en IS NOT NULL);
  ELSE
    v_caja_original_cerrada := NULL;
  END IF;

  -- ── Gate fino del Caso 3 (efectivo + caja cerrada → ajuste) ───────
  IF v_es_efectivo AND v_caja_original_cerrada AND v_rol <> 'admin' THEN
    RAISE EXCEPTION
      'Anular un pago en efectivo de una caja ya cerrada requiere administrador (genera un ajuste en la caja de hoy).';
  END IF;

  -- ── CASO 3: ajuste_positivo en la caja de HOY ─────────────────────
  -- 0180: impacta_cuenta=FALSE — el ajuste compensa el ARQUEO de hoy
  -- (la plata volvió físicamente al cajón), NO el libro de cuentas.
  IF v_es_efectivo AND v_caja_original_cerrada THEN
    v_caja_hoy := current_club_caja_abierta();
    IF v_caja_hoy IS NULL THEN
      RAISE EXCEPTION
        'No hay caja abierta para registrar el ajuste de esta anulación. Abrí la caja del día e intentá de nuevo.';
    END IF;

    v_concepto := 'Anulación pago cuota #' || v_cuota.numero
                || ' gasto #' || v_cuota.gasto_id
                || ' (pago del ' || v_cuota.fecha_pago::TEXT || ')';

    INSERT INTO caja_movimientos_manuales (
      club_id, turno_caja_id, tipo, monto, concepto, observaciones, usuario_id,
      impacta_cuenta
    ) VALUES (
      v_club_id, v_caja_hoy, 'ajuste_positivo', v_cuota.monto, v_concepto,
      v_motivo_detalle, v_usuario_id, FALSE
    )
    RETURNING id INTO v_mov_id;
  END IF;
  -- Casos 1 (no-efectivo) y 2 (efectivo + caja abierta): no se toca caja.

  -- ── Revertir la cuota a PENDIENTE ─────────────────────────────────
  -- Los 3 campos de pago a NULL (CHECK cuota_pago_atomico).
  -- 0180: cuenta_id a NULL SIEMPRE — la anulación no debe dejar rastro
  -- en el libro de cuentas (el egreso "nunca existió"). Antes en el
  -- Caso 3 se conservaba y el ajuste_positivo lo compensaba (neto 0 pero
  -- dos líneas visibles). El gasto madre NO se toca → EERR intacto.
  UPDATE gasto_cuotas
  SET fecha_pago = NULL,
      medio_pago = NULL,
      turno_caja_id = NULL,
      cuenta_id = NULL
  WHERE id = p_cuota_id;

  -- ── Rastro (snapshot del pago original, tomado ANTES del nulleo). ──
  INSERT INTO anulaciones (
    club_id, entidad_tipo, gasto_id, gasto_cuota_id,
    motivo_tipo, motivo_detalle,
    monto, fecha_original, medio_pago_original,
    caja_original_id, caja_original_cerrada, caja_movimiento_id,
    usuario_id
  ) VALUES (
    v_club_id, 'pago_cuota', NULL, p_cuota_id,
    p_motivo_tipo, v_motivo_detalle,
    v_cuota.monto, v_cuota.fecha_pago, v_cuota.medio_pago,
    v_cuota.turno_caja_id, v_caja_original_cerrada, v_mov_id,
    v_usuario_id
  )
  RETURNING * INTO v_anulacion;

  RETURN v_anulacion;
END;
$$;

COMMENT ON FUNCTION fn_anular_pago_cuota(BIGINT, VARCHAR, TEXT) IS
  'Anula el pago de una cuota (vuelve a pendiente) sin tocar el gasto madre
   (EERR intacto). Nullea los 3 campos de pago + cuenta_id (CHECK
   cuota_pago_atomico + 0180: la anulación no deja rastro en el libro de
   cuentas). Caja: nada si no-efectivo o caja abierta; ajuste_positivo HOY
   si efectivo + caja cerrada (solo arqueo, impacta_cuenta=FALSE; requiere
   caja abierta). Gate: admin O vendedor; admin only cuando genera ajuste.
   Atómica. SECURITY DEFINER (0168).';

GRANT EXECUTE ON FUNCTION fn_anular_pago_cuota(BIGINT, VARCHAR, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. v_anulaciones — libro de SEGUMIENTO de todo lo anulado/corregido.
--    Solo lectura/auditoría: NO alimenta ingresos ni saldos. Une:
--      - ventas_correcciones → ventas anuladas (venta_reemplazo_id NULL)
--        y correcciones de venta (venta_reemplazo_id NOT NULL)
--      - reserva_pagos_correcciones → cobros de turno eliminados
--        (incluye los anulados por cancelación de turno, 0180)
--      - clase_cobros_correcciones → cobros de clase eliminados
--      - anulaciones → gastos y pagos de cuota (CxP)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_anulaciones
WITH (security_invoker = true) AS

  -- 1. Ventas anuladas y correcciones de venta
  SELECT
    ('venta_corr_' || vc.id)::text AS id,
    vc.club_id,
    vc.fecha_hora,
    CASE
      WHEN vc.venta_reemplazo_id IS NOT NULL THEN 'venta_correccion'
      ELSE 'venta_anulada'
    END AS tipo,
    ('Venta #' || vc.venta_id)::text AS referencia,
    COALESCE(vc.snapshot_venta->>'observaciones', 'Venta de mostrador')::text AS detalle,
    COALESCE((vc.snapshot_venta->>'monto_total')::numeric, 0) AS monto,
    NULL::text AS medio_pago,
    vc.motivo::text AS motivo,
    vc.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol
  FROM public.ventas_correcciones vc
  LEFT JOIN public.usuarios u ON u.id = vc.usuario_id

  UNION ALL

  -- 2. Cobros de turno eliminados/anulados
  SELECT
    ('cobro_turno_' || c.id)::text AS id,
    c.club_id,
    c.fecha_hora,
    'cobro_turno'::text AS tipo,
    ('Turno #' || c.reserva_id || ' · pago #' || c.reserva_pago_id)::text AS referencia,
    COALESCE(c.snapshot_pago->>'observaciones', 'Cobro de turno')::text AS detalle,
    c.monto,
    c.medio_pago::text AS medio_pago,
    c.motivo::text AS motivo,
    c.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol
  FROM public.reserva_pagos_correcciones c
  LEFT JOIN public.usuarios u ON u.id = c.usuario_id

  UNION ALL

  -- 3. Cobros de clase eliminados/anulados
  SELECT
    ('cobro_clase_' || c.id)::text AS id,
    c.club_id,
    c.fecha_hora,
    'cobro_clase'::text AS tipo,
    ('Clase #' || c.clase_id || ' · cobro #' || c.clase_cobro_id)::text AS referencia,
    COALESCE(c.snapshot_cobro->>'observaciones', 'Cobro de clase')::text AS detalle,
    c.monto,
    c.medio_pago::text AS medio_pago,
    c.motivo::text AS motivo,
    c.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol
  FROM public.clase_cobros_correcciones c
  LEFT JOIN public.usuarios u ON u.id = c.usuario_id

  UNION ALL

  -- 4. Gastos anulados
  SELECT
    ('gasto_' || a.id)::text AS id,
    a.club_id,
    a.fecha_hora,
    'gasto'::text AS tipo,
    ('Gasto #' || a.gasto_id)::text AS referencia,
    COALESCE(a.motivo_detalle, a.motivo_tipo)::text AS detalle,
    a.monto,
    a.medio_pago_original::text AS medio_pago,
    COALESCE(a.motivo_detalle, a.motivo_tipo)::text AS motivo,
    a.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol
  FROM public.anulaciones a
  LEFT JOIN public.usuarios u ON u.id = a.usuario_id
  WHERE a.entidad_tipo = 'gasto'

  UNION ALL

  -- 5. Pagos de cuota (CxP) anulados
  SELECT
    ('cuota_' || a.id)::text AS id,
    a.club_id,
    a.fecha_hora,
    'pago_cuota'::text AS tipo,
    ('Cuota #' || a.gasto_cuota_id || ' · gasto #' || COALESCE(gc.gasto_id::text, '?'))::text AS referencia,
    COALESCE(a.motivo_detalle, a.motivo_tipo)::text AS detalle,
    a.monto,
    a.medio_pago_original::text AS medio_pago,
    COALESCE(a.motivo_detalle, a.motivo_tipo)::text AS motivo,
    a.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol
  FROM public.anulaciones a
  LEFT JOIN public.gasto_cuotas gc ON gc.id = a.gasto_cuota_id
  LEFT JOIN public.usuarios u ON u.id = a.usuario_id
  WHERE a.entidad_tipo = 'pago_cuota';

GRANT SELECT ON public.v_anulaciones TO authenticated;

COMMENT ON VIEW public.v_anulaciones IS
  'Libro de seguimiento de TODO lo anulado/corregido (ventas, cobros de
   turno y clase, gastos, pagos de cuota). Solo auditoría — NO alimenta
   ingresos ni saldos. 0180.';

-- Los snapshots de corrección ahora se escriben SIEMPRE (antes solo
-- cuando el cobro era de una caja ya cerrada y lo hacía un admin).
COMMENT ON TABLE public.reserva_pagos_correcciones IS
  'Auditoría de cobros de reserva eliminados/anulados. 0180: se escribe
   en TODA eliminación de cobro (seguimiento), no solo caja cerrada.';
COMMENT ON TABLE public.clase_cobros_correcciones IS
  'Auditoría de cobros de clase eliminados/anulados. 0180: se escribe
   en TODA eliminación de cobro (seguimiento), no solo caja cerrada.';

COMMIT;

-- ============================================================================
-- Fin de la migración 0180_anulaciones_limpias_libro_cuentas.sql
-- ============================================================================

-- ============================================================================
-- VERIFICACIONES POST-MIGRACIÓN — CORRER MANUALMENTE
-- ============================================================================
-- (a) Reservas canceladas: SELECT rp.* FROM reserva_pagos rp JOIN reservas r
--     ON r.id = rp.reserva_id WHERE r.estado='cancelada' AND rp.tipo<>'sena'
--     → 0 filas (solo quedan señas).
-- (b) Cancelar un turno con cobros → en Transferencias/Movimientos de
--     cuenta solo queda la seña; el resto desaparece.
-- (c) Si el cobro anulado era efectivo de caja cerrada → aparece un
--     ajuste_negativo en la caja ABIERTA (arqueo), no en la cuenta.
-- (d) Signo reserva 28046: sus $54.500 de pagos no-seña ya no aparecen
--     en fn_transferencias_dia ni en v_movimientos_cuenta_detalle.
