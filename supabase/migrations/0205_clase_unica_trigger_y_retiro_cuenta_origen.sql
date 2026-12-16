-- ============================================================================
-- 0205 — Fix trigger anti-overlap de clases únicas + retiro con cuenta origen
-- ----------------------------------------------------------------------------
-- 1. fn_check_clase_no_overlap_reservas: la versión vigente en producción
--    (0113) ignoraba es_recurrente/fecha_clase y comparaba la clase contra
--    TODAS las reservas futuras del mismo día de semana → una clase única
--    fallaba con "se solapa con una reserva existente el <fecha de otra
--    semana>". Se re-crea la versión correcta (0132): para es_recurrente=FALSE
--    sólo valida reservas en fecha_clase; para recurrentes, por día de semana.
--
-- 2. fn_cerrar_caja: el retiro del efectivo contado quedaba hardcodeado a la
--    cuenta caja física. Ahora p_contado_cuenta_id se interpreta según la
--    acción: 'deposito' → cuenta destino (sin cambios); 'retiro' → cuenta
--    origen del retiro (cualquier cuenta activa del club; default caja física
--    si no se envía, compatible con callers anteriores).
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Trigger anti-overlap clases ↔ reservas (versión correcta)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_check_clase_no_overlap_reservas()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_conflicto RECORD;
  v_dur_interval INTERVAL;
BEGIN
  -- Una clase inactiva no ocupa la grilla, no hace falta validar.
  IF NEW.activa = FALSE THEN
    RETURN NEW;
  END IF;

  v_dur_interval := (NEW.duracion_min || ' minutes')::interval;

  SELECT
    r.fecha,
    r.hora_inicio,
    r.hora_fin,
    j.nombre AS jugador_nombre
    INTO v_conflicto
  FROM reservas r
  LEFT JOIN jugadores j ON j.id = r.jugador_id
  WHERE r.club_id = NEW.club_id
    AND r.cancha_id = NEW.cancha_id
    AND r.fecha >= CURRENT_DATE
    AND r.estado != 'cancelada'
    AND (
      (NEW.es_recurrente IS NOT FALSE AND EXTRACT(ISODOW FROM r.fecha)::INT = ANY(NEW.dias_semana))
      OR
      (NEW.es_recurrente IS FALSE AND r.fecha = NEW.fecha_clase)
    )
    AND tsrange(
      (r.fecha + r.hora_inicio)::timestamp,
      (r.fecha + r.hora_inicio + (r.duracion_min || ' minutes')::interval)::timestamp
    ) && tsrange(
      (r.fecha + NEW.hora_inicio)::timestamp,
      (r.fecha + NEW.hora_inicio + v_dur_interval)::timestamp
    )
  ORDER BY r.fecha, r.hora_inicio
  LIMIT 1;

  IF FOUND THEN
    RAISE EXCEPTION
      'No se puede crear o modificar la clase porque se solapa con una reserva existente el % a las % (jugador: %). Cancelá o mové la reserva primero.',
      to_char(v_conflicto.fecha, 'DD/MM/YYYY'),
      to_char(v_conflicto.hora_inicio, 'HH24:MI'),
      COALESCE(v_conflicto.jugador_nombre, 'anónimo');
  END IF;

  RETURN NEW;
END;
$$;

-- ============================================================================
-- 2. fn_cerrar_caja — retiro con cuenta de origen elegible
--    (idéntica a 0190 salvo la rama 'retiro' del bloque de contado)
-- ============================================================================
DROP FUNCTION IF EXISTS public.fn_cerrar_caja(BIGINT, DECIMAL, TEXT, VARCHAR, BIGINT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_cerrar_caja(
  p_turno_caja_id BIGINT,
  p_efectivo_contado DECIMAL,
  p_observaciones TEXT DEFAULT NULL,
  p_diferencia_accion VARCHAR DEFAULT NULL,
  p_diferencia_cuenta_id BIGINT DEFAULT NULL,
  p_diferencia_motivo TEXT DEFAULT NULL,
  p_contado_accion VARCHAR DEFAULT NULL,
  p_contado_monto DECIMAL DEFAULT NULL,
  p_contado_cuenta_id BIGINT DEFAULT NULL
)
RETURNS public.turnos_caja
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_turno public.turnos_caja;
  v_entradas_cobros DECIMAL(12,2);
  v_movimientos_neto DECIMAL(12,2);
  v_otros_ingresos_efectivo DECIMAL(12,2);
  v_gastos_efectivo DECIMAL(12,2);
  v_cuotas_efectivo DECIMAL(12,2);
  v_transferencias_neto DECIMAL(12,2);
  v_esperado DECIMAL(12,2);
  v_diferencia DECIMAL(12,2);
  v_cuenta_caja BIGINT;
  v_cuenta_destino BIGINT;
  v_cuenta_retiro BIGINT;
  v_uni_id BIGINT;
  v_uni_nombre VARCHAR(80);
  v_accion VARCHAR;
  v_motivo TEXT;
  -- 0190: disposición del efectivo contado
  v_contado_accion VARCHAR;
  v_salida_contado DECIMAL(12,2) := 0;
BEGIN
  IF current_user_rol() NOT IN ('admin','vendedor')
     AND NOT has_user_permission('caja', 'editar') THEN
    RAISE EXCEPTION 'No tenés permisos para cerrar la caja.';
  END IF;
  IF p_efectivo_contado IS NULL OR p_efectivo_contado < 0 THEN
    RAISE EXCEPTION 'El efectivo contado es obligatorio y no puede ser negativo.';
  END IF;

  v_club_id := current_club_id();

  SELECT * INTO v_turno
  FROM public.turnos_caja
  WHERE id = p_turno_caja_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Caja no encontrada.';
  END IF;
  IF v_turno.cerrada_en IS NOT NULL THEN
    RAISE EXCEPTION 'Esta caja ya está cerrada.';
  END IF;

  -- Entradas de cobros que entran al cajón (es_caja_fisica).
  -- 0188: + abonos de mesas buffet (buffet_mesa_cobros).
  SELECT COALESCE(SUM(
    CASE WHEN tipo = 'reembolso' THEN -monto ELSE monto END
  ), 0)
  INTO v_entradas_cobros
  FROM (
    SELECT monto, tipo
      FROM public.reserva_pagos
      WHERE turno_caja_id = p_turno_caja_id
        AND cuenta_id IN (SELECT id FROM public.cuentas
                          WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    UNION ALL
    SELECT vp.monto, 'pago' AS tipo
      FROM public.venta_pagos vp
      WHERE vp.turno_caja_id = p_turno_caja_id
        AND vp.cuenta_id IN (SELECT id FROM public.cuentas
                             WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    UNION ALL
    SELECT monto, 'pago' AS tipo
      FROM public.clase_cobros
      WHERE turno_caja_id = p_turno_caja_id
        AND cuenta_id IN (SELECT id FROM public.cuentas
                          WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    UNION ALL
    SELECT mc.monto, 'pago' AS tipo
      FROM public.buffet_mesa_cobros mc
      WHERE mc.turno_caja_id = p_turno_caja_id
        AND mc.cuenta_id IN (SELECT id FROM public.cuentas
                             WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
  ) entradas;

  SELECT COALESCE(SUM(
    CASE WHEN tipo = 'ajuste_positivo' THEN monto ELSE -monto END
  ), 0)
  INTO v_movimientos_neto
  FROM public.caja_movimientos_manuales
  WHERE turno_caja_id = p_turno_caja_id;

  SELECT COALESCE(SUM(monto), 0)
  INTO v_otros_ingresos_efectivo
  FROM public.otros_ingresos
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM public.cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    AND activo = TRUE;

  SELECT COALESCE(SUM(monto), 0)
  INTO v_gastos_efectivo
  FROM public.gastos
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM public.cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE)
    AND activo = TRUE;

  SELECT COALESCE(SUM(monto), 0)
  INTO v_cuotas_efectivo
  FROM public.gasto_cuotas
  WHERE turno_caja_id = p_turno_caja_id
    AND cuenta_id IN (SELECT id FROM public.cuentas
                      WHERE club_id = v_club_id AND es_caja_fisica = TRUE);

  SELECT COALESCE(SUM(
    (CASE WHEN cuenta_destino_id IN (SELECT id FROM public.cuentas
          WHERE club_id = v_club_id AND es_caja_fisica = TRUE) THEN monto ELSE 0 END)
    -
    (CASE WHEN cuenta_origen_id  IN (SELECT id FROM public.cuentas
          WHERE club_id = v_club_id AND es_caja_fisica = TRUE) THEN monto ELSE 0 END)
  ), 0)
  INTO v_transferencias_neto
  FROM public.transferencias
  WHERE turno_caja_id = p_turno_caja_id;

  v_esperado := v_turno.monto_apertura
              + v_entradas_cobros
              + v_movimientos_neto
              + v_otros_ingresos_efectivo
              - v_gastos_efectivo
              - v_cuotas_efectivo
              + v_transferencias_neto;

  v_diferencia := p_efectivo_contado - v_esperado;

  -- 0190: la cuenta de caja física se necesita tanto para la diferencia
  -- como para la disposición del contado — se resuelve una sola vez.
  SELECT c.id INTO v_cuenta_caja
  FROM public.cuentas c
  WHERE c.club_id = v_club_id
    AND c.es_caja_fisica = TRUE
    AND c.activa = TRUE
  ORDER BY c.orden, c.id
  LIMIT 1;

  IF ABS(v_diferencia) > 0.01 THEN
    v_motivo := NULLIF(TRIM(COALESCE(p_diferencia_motivo, '')), '');
    IF v_motivo IS NULL THEN
      RAISE EXCEPTION
        'La caja tiene una diferencia de % — indicá el motivo para poder cerrar.',
        TO_CHAR(v_diferencia, 'FM999G999G999D99');
    END IF;

    IF v_cuenta_caja IS NULL THEN
      RAISE EXCEPTION
        'No hay cuenta de caja física activa para asentar la diferencia.';
    END IF;

    IF v_diferencia > 0 THEN
      v_accion := NULLIF(TRIM(COALESCE(p_diferencia_accion, '')), '');
      IF v_accion NOT IN ('dejar_en_caja','retirado') THEN
        RAISE EXCEPTION
          'Hay un sobrante de % — indicá si queda en caja o se retiró/depositó.',
          TO_CHAR(v_diferencia, 'FM999G999G999D99');
      END IF;

      IF v_accion = 'dejar_en_caja' THEN
        v_cuenta_destino := v_cuenta_caja;
      ELSE
        SELECT c.id INTO v_cuenta_destino
        FROM public.cuentas c
        WHERE c.id = p_diferencia_cuenta_id
          AND c.club_id = v_club_id
          AND c.activa = TRUE;
        IF v_cuenta_destino IS NULL THEN
          RAISE EXCEPTION 'La cuenta destino del sobrante no existe o no pertenece a tu club.';
        END IF;
        IF EXISTS (
          SELECT 1 FROM public.cuentas c
          WHERE c.id = v_cuenta_destino AND c.es_caja_fisica = TRUE
        ) THEN
          RAISE EXCEPTION
            'Si el sobrante queda en caja elegí "Queda en caja"; si se depositó, elegí una cuenta que no sea la caja física.';
        END IF;
      END IF;

      SELECT u.id, u.nombre INTO v_uni_id, v_uni_nombre
      FROM public.unidades_negocio u
      WHERE u.club_id = v_club_id
        AND u.tipo = 'financiero'
        AND u.activa = TRUE
      ORDER BY u.orden, u.id
      LIMIT 1;
      IF v_uni_id IS NULL THEN
        RAISE EXCEPTION
          'El club no tiene la unidad Financiero configurada. Inicializá las finanzas del club antes de cerrar con sobrante.';
      END IF;

      INSERT INTO public.otros_ingresos (
        club_id, unidad_id, unidad_nombre, unidad_tipo,
        concepto, monto, fecha, fecha_cobro, medio_pago,
        turno_caja_id, cuenta_id, observaciones, usuario_id,
        es_sobrante_arqueo
      ) VALUES (
        v_club_id, v_uni_id, v_uni_nombre, 'financiero',
        'Sobrante de arqueo', v_diferencia, CURRENT_DATE, CURRENT_DATE, 'efectivo',
        p_turno_caja_id, v_cuenta_destino, v_motivo, auth.uid(),
        TRUE
      );

    ELSE
      IF p_diferencia_cuenta_id IS NOT NULL THEN
        SELECT c.id INTO v_cuenta_destino
        FROM public.cuentas c
        WHERE c.id = p_diferencia_cuenta_id
          AND c.club_id = v_club_id
          AND c.activa = TRUE;
        IF v_cuenta_destino IS NULL THEN
          RAISE EXCEPTION 'La cuenta destino del faltante no existe o no pertenece a tu club.';
        END IF;
        IF v_cuenta_destino = v_cuenta_caja OR EXISTS (
          SELECT 1 FROM public.cuentas c
          WHERE c.id = v_cuenta_destino AND c.es_caja_fisica = TRUE
        ) THEN
          RAISE EXCEPTION
            'La cuenta destino del faltante no puede ser la caja física.';
        END IF;

        INSERT INTO public.transferencias (
          club_id, cuenta_origen_id, cuenta_destino_id, monto, fecha,
          concepto, observaciones, turno_caja_id, usuario_id
        ) VALUES (
          v_club_id, v_cuenta_caja, v_cuenta_destino, ABS(v_diferencia),
          CURRENT_DATE, 'Faltante de arqueo', v_motivo, NULL, auth.uid()
        );
      ELSE
        INSERT INTO public.caja_movimientos_manuales (
          club_id, turno_caja_id, tipo, monto, concepto, observaciones,
          usuario_id, cuenta_id, impacta_cuenta
        ) VALUES (
          v_club_id, p_turno_caja_id, 'ajuste_negativo', ABS(v_diferencia),
          'Faltante de arqueo', v_motivo, auth.uid(),
          v_cuenta_caja, TRUE
        );
      END IF;
    END IF;
  END IF;

  -- ========================================================================
  -- 0190: qué pasa con el EFECTIVO CONTADO (aplica a los 3 casos:
  -- faltante, cuadrado y sobrante).
  --   'pasa'     → queda en el cajón, pasa a la próxima apertura (default).
  --   'retiro'   → sale del club: INSERT en retiros. 0205: la cuenta de
  --                origen es elegible vía p_contado_cuenta_id (cualquier
  --                cuenta activa del club); default = caja física.
  --   'deposito' → transferencia caja→cuenta destino (turno_caja_id NULL:
  --                el contado ya la refleja; atarla la contaría dos veces).
  -- En retiro/deposito el monto es editable (default = todo el contado);
  -- lo que no se saca pasa a la próxima caja.
  -- ========================================================================
  v_contado_accion := NULLIF(TRIM(COALESCE(p_contado_accion, '')), '');
  IF v_contado_accion IS NULL THEN
    v_contado_accion := 'pasa';
  END IF;
  IF v_contado_accion NOT IN ('pasa','retiro','deposito') THEN
    RAISE EXCEPTION 'Acción inválida para el efectivo contado.';
  END IF;

  IF v_contado_accion IN ('retiro','deposito') AND p_efectivo_contado > 0 THEN
    IF v_cuenta_caja IS NULL THEN
      RAISE EXCEPTION
        'No hay cuenta de caja física activa para asentar la salida de efectivo.';
    END IF;

    v_salida_contado := COALESCE(p_contado_monto, p_efectivo_contado);
    IF v_salida_contado <= 0 OR v_salida_contado > p_efectivo_contado + 0.005 THEN
      RAISE EXCEPTION
        'El monto que sale del cajón debe ser mayor a 0 y no superar el efectivo contado (%).',
        TO_CHAR(p_efectivo_contado, 'FM999G999G999D99');
    END IF;

    IF v_contado_accion = 'deposito' THEN
      SELECT c.id INTO v_cuenta_destino
      FROM public.cuentas c
      WHERE c.id = p_contado_cuenta_id
        AND c.club_id = v_club_id
        AND c.activa = TRUE;
      IF v_cuenta_destino IS NULL THEN
        RAISE EXCEPTION 'La cuenta destino del depósito no existe o no pertenece a tu club.';
      END IF;
      IF v_cuenta_destino = v_cuenta_caja OR EXISTS (
        SELECT 1 FROM public.cuentas c
        WHERE c.id = v_cuenta_destino AND c.es_caja_fisica = TRUE
      ) THEN
        RAISE EXCEPTION
          'La cuenta destino del depósito no puede ser la caja física.';
      END IF;

      INSERT INTO public.transferencias (
        club_id, cuenta_origen_id, cuenta_destino_id, monto, fecha,
        concepto, observaciones, turno_caja_id, usuario_id
      ) VALUES (
        v_club_id, v_cuenta_caja, v_cuenta_destino, v_salida_contado,
        CURRENT_DATE, 'Depósito de efectivo al cierre', p_observaciones,
        NULL, auth.uid()
      );
    ELSE
      -- 'retiro': sale del club → tabla retiros. 0205: cuenta origen
      -- elegible (default caja física) → resta saldo de la cuenta elegida
      -- en el libro mayor y el resultado final del EERR.
      v_cuenta_retiro := v_cuenta_caja;
      IF p_contado_cuenta_id IS NOT NULL THEN
        SELECT c.id INTO v_cuenta_retiro
        FROM public.cuentas c
        WHERE c.id = p_contado_cuenta_id
          AND c.club_id = v_club_id
          AND c.activa = TRUE;
        IF v_cuenta_retiro IS NULL THEN
          RAISE EXCEPTION
            'La cuenta de origen del retiro no existe, no está activa o no pertenece a tu club.';
        END IF;
      END IF;

      INSERT INTO public.retiros (
        club_id, fecha, monto, motivo, observaciones, cuenta_id, usuario_id
      ) VALUES (
        v_club_id, CURRENT_DATE, v_salida_contado,
        'Retiro de efectivo al cierre de caja', p_observaciones,
        v_cuenta_retiro, auth.uid()
      );
    END IF;
  END IF;

  UPDATE public.turnos_caja
  SET cerrada_en = NOW(),
      usuario_cierre = auth.uid(),
      efectivo_esperado = v_esperado,
      efectivo_contado = p_efectivo_contado,
      diferencia = v_diferencia,
      observaciones_cierre = p_observaciones,
      salida_efectivo = CASE WHEN v_contado_accion IN ('retiro','deposito')
                             THEN v_salida_contado ELSE NULL END,
      salida_efectivo_accion = CASE WHEN v_contado_accion IN ('retiro','deposito')
                                    THEN v_contado_accion ELSE NULL END,
      salida_efectivo_cuenta_id = CASE
        WHEN v_contado_accion = 'deposito' THEN v_cuenta_destino
        WHEN v_contado_accion = 'retiro' THEN v_cuenta_retiro
        ELSE NULL END
  WHERE id = p_turno_caja_id
  RETURNING * INTO v_turno;

  RETURN v_turno;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cerrar_caja(BIGINT, DECIMAL, TEXT, VARCHAR, BIGINT, TEXT, VARCHAR, DECIMAL, BIGINT)
  TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;
