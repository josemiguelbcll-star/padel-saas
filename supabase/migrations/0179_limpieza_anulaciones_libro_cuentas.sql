-- ============================================================================
-- 0179_limpieza_anulaciones_libro_cuentas.sql
-- ============================================================================
-- Problema: al anular un cobro/pago, el libro mayor de cuentas
-- (v_movimientos_cuenta / v_movimientos_cuenta_detalle) mostraba el cobro
-- original "+" y la reversión "−" como dos líneas ("sigue saliendo y
-- duplicado"), y para cobros de turno/clase con caja cerrada había un bug
-- peor: el pago se borraba (desaparecía el +) Y el ajuste_negativo restaba
-- otro − en la cuenta → doble resta fantasma.
--
-- Causa raíz: caja_movimientos_manuales cumple DOS roles — ajuste del
-- arqueo físico (fn_cerrar_caja) y movimiento del libro mayor de cuentas
-- (v_movimientos_cuenta lo imputa vía medio_cuenta_default['efectivo']).
-- Los ajustes generados por ANULACIONES solo deben cumplir el primero:
-- el cobro original ya salió del libro mayor por su propia vía
-- (venta_pagos filtrada por activa, reserva_pagos/clase_cobros borrados,
-- gasto_cuotas con cuenta_id nuleado).
--
-- Fix:
--   1. caja_movimientos_manuales.impacta_cuenta BOOLEAN DEFAULT TRUE.
--      Los ajustes de anulaciones de venta/turno/clase → FALSE (solo
--      arqueo). Ajustes manuales y el de fn_anular_pago_cuota → TRUE.
--   2. v_movimientos_cuenta: venta_pagos solo de ventas activas;
--      venta_reversiones solo de ventas activas (hoy todas son de
--      anuladas → quedan fuera, igual que su +); caja_manual solo si
--      impacta_cuenta.
--   3. v_movimientos_cuenta_detalle_sin_reversion: mismo criterio.
--   4. v_movimientos_cuenta_detalle: rama venta_reversion exige venta
--      activa (antes exigía cuenta NO caja-física → revertía el doble
--      conteo pero dejaba líneas huérfanas en el detalle).
--   5. fn_anular_venta / fn_eliminar_pago_reserva / fn_borrar_cobro_clase:
--      su ajuste_negativo se marca impacta_cuenta=FALSE.
--   6. fn_transferencias_dia: pasa de filtrar por MEDIO de pago
--      (medio='transferencia') a filtrar por CUENTA destino
--      (cuentas.es_caja_fisica = FALSE). Motivo: los clubes eligen la
--      cuenta a mano y un cobro "mp" puede caer en Brubank/Galicia/etc.
--      — antes era invisible en Transferencias aunque figurara en
--      Movimientos de cuenta. Se mantiene el medio='transferencia' como
--      condición alternativa para cobros viejos con cuenta_id NULL.
--      Además las ventas se listan por venta_pagos (granularidad real,
--      igual que el libro mayor) y se agregan las reversiones
--      (negativas) de ventas anuladas.
--   7. v_movimientos_cuenta_detalle_sin_reversion y
--      v_movimientos_cuenta_detalle: nueva columna turno_caja_id al final
--      (permite filtrar Movimientos de cuenta por turno de caja en el
--      frontend). Gastos/CxP/transferencias internas van con NULL.
--   7. Backfill: los ajustes de anulaciones YA existentes quedan
--      impacta_cuenta=FALSE (mismo criterio que los nuevos).
--
-- NO se toca: fn_anular_pago_cuota (su ajuste_positivo SÍ compensa el
-- egreso que queda en la cuota → impacta_cuenta=TRUE), ajustes manuales,
-- arqueo (fn_cerrar_caja lee todos los movimientos sin mirar el flag),
-- flujo de caja (fn_flujo_caja es independiente).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Columna flag en caja_movimientos_manuales
-- ----------------------------------------------------------------------------
ALTER TABLE public.caja_movimientos_manuales
  ADD COLUMN IF NOT EXISTS impacta_cuenta BOOLEAN NOT NULL DEFAULT TRUE;

COMMENT ON COLUMN public.caja_movimientos_manuales.impacta_cuenta IS
  'TRUE (default): el movimiento impacta el libro mayor de cuentas
   (v_movimientos_cuenta lo imputa a la cuenta Efectivo vía
   medio_cuenta_default). FALSE: es solo un ajuste del arqueo físico del
   turno (anulaciones de cobros/ventas ya reflejadas por su propia vía).
   0179.';

-- ----------------------------------------------------------------------------
-- 2. Backfill: marcar los ajustes de anulaciones ya existentes.
--    Patrones exactos de concepto generados por las RPCs:
--      'Reversión de la venta #N: ...'      → fn_anular_venta
--      'Corrección de cobro (reserva #N)'   → fn_eliminar_pago_reserva
--      'Corrección de cobro de clase ...'   → fn_borrar_cobro_clase
--    'Anulación pago cuota #N' NO se toca (fn_anular_pago_cuota necesita TRUE).
-- ----------------------------------------------------------------------------
UPDATE public.caja_movimientos_manuales
SET impacta_cuenta = FALSE
WHERE concepto LIKE 'Reversión de la venta #%'
   OR concepto LIKE 'Corrección de cobro%';

-- ----------------------------------------------------------------------------
-- 3. fn_anular_venta — cuerpo vigente de 0177 + impacta_cuenta=FALSE
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_anular_venta(
  p_venta_id BIGINT,
  p_motivo TEXT
)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := public.current_club_id();
  v_usuario_id UUID := auth.uid();
  v_venta public.ventas;
  v_caja_abierta BIGINT;
  v_efectivo DECIMAL(12,2);
  v_mov_id BIGINT;
BEGIN
  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión de club activa.';
  END IF;
  IF NOT has_user_permission('ventas', 'editar') THEN
    RAISE EXCEPTION 'No tenés permiso para anular ventas.';
  END IF;
  IF NULLIF(BTRIM(p_motivo), '') IS NULL THEN
    RAISE EXCEPTION 'Indicá el motivo de la anulación.';
  END IF;

  SELECT * INTO v_venta
  FROM public.ventas
  WHERE id = p_venta_id AND club_id = v_club_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'No se encontró la venta en este club.';
  END IF;
  IF NOT v_venta.activa THEN
    RAISE EXCEPTION 'La venta ya está anulada.';
  END IF;

  PERFORM 1
  FROM public.productos p
  JOIN public.venta_items vi ON vi.producto_id = p.id
  WHERE vi.venta_id = p_venta_id AND vi.club_id = v_club_id
    AND p.club_id = v_club_id
  ORDER BY p.id
  FOR UPDATE OF p;

  INSERT INTO public.ventas_correcciones (
    club_id, venta_id, motivo, snapshot_venta, usuario_id
  )
  SELECT v_club_id, p_venta_id, BTRIM(p_motivo),
    jsonb_build_object(
      'venta', to_jsonb(v_venta),
      'items', COALESCE((SELECT jsonb_agg(to_jsonb(vi)) FROM public.venta_items vi
        WHERE vi.venta_id = p_venta_id), '[]'::jsonb),
      'pagos', COALESCE((SELECT jsonb_agg(to_jsonb(vp)) FROM public.venta_pagos vp
        WHERE vp.venta_id = p_venta_id), '[]'::jsonb)
    ), v_usuario_id;

  INSERT INTO public.movimientos_stock (
    club_id, producto_id, cantidad, fuente, venta_id, observaciones, usuario_id
  )
  SELECT vi.club_id, vi.producto_id, vi.cantidad, 'anulacion_venta',
    p_venta_id, 'Reversión de venta #' || p_venta_id || ': ' || BTRIM(p_motivo), v_usuario_id
  FROM public.venta_items vi
  WHERE vi.venta_id = p_venta_id AND vi.club_id = v_club_id;

  INSERT INTO public.venta_pagos_reversiones (
    club_id, venta_id, venta_pago_id, monto, medio_pago, cuenta_id, usuario_id
  )
  SELECT vp.club_id, vp.venta_id, vp.id, vp.monto, vp.medio_pago, vp.cuenta_id, v_usuario_id
  FROM public.venta_pagos vp
  WHERE vp.venta_id = p_venta_id AND vp.club_id = v_club_id;

  SELECT COALESCE(SUM(vp.monto), 0) INTO v_efectivo
  FROM public.venta_pagos vp
  LEFT JOIN public.cuentas c ON c.id = vp.cuenta_id AND c.club_id = v_club_id
  WHERE vp.venta_id = p_venta_id
    AND (
      c.es_caja_fisica = TRUE
      OR (vp.cuenta_id IS NULL AND vp.medio_pago = 'efectivo')
    );

  IF v_efectivo > 0 THEN
    v_caja_abierta := public.current_club_caja_abierta();
    IF v_caja_abierta IS NULL THEN
      RAISE EXCEPTION 'No hay caja abierta para registrar la reversión del efectivo.';
    END IF;
    -- 0179: impacta_cuenta=FALSE — el ajuste es solo para el arqueo de hoy.
    -- La venta queda activa=false → su venta_pago sale del libro mayor por
    -- el filtro de v_movimientos_cuenta; la reversión NO debe descontar
    -- otra vez en la cuenta (doble resta).
    INSERT INTO public.caja_movimientos_manuales (
      club_id, turno_caja_id, tipo, monto, concepto, usuario_id, impacta_cuenta
    ) VALUES (
      v_club_id, v_caja_abierta, 'ajuste_negativo', v_efectivo,
      'Reversión de la venta #' || p_venta_id || ': ' || BTRIM(p_motivo),
      v_usuario_id, FALSE
    ) RETURNING id INTO v_mov_id;
  END IF;

  UPDATE public.ventas SET activa = FALSE
  WHERE id = p_venta_id AND club_id = v_club_id;

  RETURN p_venta_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_anular_venta(BIGINT, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_anular_venta(BIGINT, TEXT) FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 4. fn_eliminar_pago_reserva — cuerpo vigente de 0174 + impacta_cuenta=FALSE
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

  IF v_caja_cerrada THEN
    IF v_rol <> 'admin' THEN
      RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede corregirlo, indicando el motivo.';
    END IF;
    IF NULLIF(BTRIM(p_motivo), '') IS NULL THEN
      RAISE EXCEPTION 'Indicá el motivo de la corrección.';
    END IF;

    INSERT INTO public.reserva_pagos_correcciones (
      club_id, reserva_id, reserva_pago_id, motivo, snapshot_pago,
      monto, medio_pago, turno_caja_id, usuario_id
    ) VALUES (
      current_club_id(), v_reserva.id, v_pago.id, BTRIM(p_motivo), to_jsonb(v_pago),
      v_pago.monto, v_pago.medio_pago, v_pago.turno_caja_id, auth.uid()
    );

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
-- 5. fn_borrar_cobro_clase — cuerpo vigente de 0174 + impacta_cuenta=FALSE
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

  IF v_caja_cerrada THEN
    IF v_rol <> 'admin' THEN
      RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede corregirlo, indicando el motivo.';
    END IF;
    IF NULLIF(BTRIM(p_motivo), '') IS NULL THEN
      RAISE EXCEPTION 'Indicá el motivo de la corrección.';
    END IF;

    INSERT INTO public.clase_cobros_correcciones (
      club_id, clase_id, clase_cobro_id, fecha, motivo, snapshot_cobro,
      monto, medio_pago, cuenta_id, turno_caja_id, usuario_id
    ) VALUES (
      v_club_id, v_cobro.clase_id, v_cobro.id, v_cobro.fecha,
      BTRIM(p_motivo), to_jsonb(v_cobro),
      v_cobro.monto, v_cobro.medio_pago, v_cobro.cuenta_id,
      v_cobro.turno_caja_id, auth.uid()
    );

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
-- 6. v_movimientos_cuenta — ventas solo activas; reversión solo de ventas
--    activas; caja_manual solo si impacta_cuenta.
--    Mismo contrato de columnas → CREATE OR REPLACE válido.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_movimientos_cuenta
WITH (security_invoker = true) AS
  SELECT rp.cuenta_id, rp.club_id, rp.fecha_hora AS fecha,
         'reserva_pago'::text AS origen, rp.id AS ref_id,
         (CASE WHEN rp.tipo = 'reembolso' THEN -1 ELSE 1 END)::smallint AS signo,
         rp.monto AS monto
  FROM public.reserva_pagos rp WHERE rp.cuenta_id IS NOT NULL
  UNION ALL
  SELECT cc.cuenta_id, cc.club_id, cc.fecha_hora, 'clase_cobro', cc.id, 1::smallint, cc.monto
  FROM public.clase_cobros cc WHERE cc.cuenta_id IS NOT NULL
  UNION ALL
  -- 0179: solo pagos de ventas ACTIVAS (una venta anulada no genera
  -- movimiento en el libro; su reversión tampoco — ver siguiente rama).
  SELECT vp.cuenta_id, vp.club_id, vp.fecha_hora, 'venta_pago', vp.id, 1::smallint, vp.monto
  FROM public.venta_pagos vp
  JOIN public.ventas v ON v.id = vp.venta_id AND v.club_id = vp.club_id AND v.activa = TRUE
  WHERE vp.cuenta_id IS NOT NULL
  UNION ALL
  -- 0179: reversión de pagos de venta. Solo si la venta sigue activa
  -- (hoy todas las reversiónes son de ventas anuladas → quedan fuera,
  -- consistente con el filtro del venta_pago original).
  SELECT vpr.cuenta_id, vpr.club_id, vpr.fecha_hora, 'venta_reversion', vpr.id,
         (-1)::smallint, vpr.monto
  FROM public.venta_pagos_reversiones vpr
  JOIN public.ventas v ON v.id = vpr.venta_id AND v.club_id = vpr.club_id AND v.activa = TRUE
  JOIN public.cuentas c ON c.id = vpr.cuenta_id
  WHERE vpr.cuenta_id IS NOT NULL
  UNION ALL
  SELECT g.cuenta_id, g.club_id, g.fecha_pago::timestamptz, 'gasto', g.id, (-1)::smallint, g.monto
  FROM public.gastos g WHERE g.cuenta_id IS NOT NULL AND g.activo = TRUE
  UNION ALL
  SELECT oi.cuenta_id, oi.club_id, oi.fecha_cobro::timestamptz, 'otro_ingreso', oi.id, 1::smallint, oi.monto
  FROM public.otros_ingresos oi WHERE oi.cuenta_id IS NOT NULL AND oi.activo = TRUE
  UNION ALL
  SELECT gc.cuenta_id, gc.club_id, gc.fecha_pago::timestamptz, 'gasto_cuota', gc.id, (-1)::smallint, gc.monto
  FROM public.gasto_cuotas gc WHERE gc.cuenta_id IS NOT NULL
  UNION ALL
  -- 0179: los ajustes de anulaciones (impacta_cuenta=FALSE) NO entran al
  -- libro de cuentas — son solo para el arqueo físico del turno.
  SELECT mcd.cuenta_id, cm.club_id, cm.fecha_hora, 'caja_manual', cm.id,
         (CASE WHEN cm.tipo = 'ajuste_positivo' THEN 1 ELSE -1 END)::smallint, cm.monto
  FROM public.caja_movimientos_manuales cm
  JOIN public.medio_cuenta_default mcd ON mcd.club_id = cm.club_id AND mcd.medio_pago = 'efectivo'
  WHERE cm.impacta_cuenta = TRUE
  UNION ALL
  SELECT tr.cuenta_origen_id, tr.club_id, tr.fecha::timestamptz, 'transferencia_origen', tr.id, (-1)::smallint, tr.monto
  FROM public.transferencias tr
  UNION ALL
  SELECT tr.cuenta_destino_id, tr.club_id, tr.fecha::timestamptz, 'transferencia_destino', tr.id, 1::smallint, tr.monto
  FROM public.transferencias tr;

COMMENT ON VIEW public.v_movimientos_cuenta IS
  'Libro mayor derivado de tesorería. 0179: venta_pagos y
   venta_pagos_reversiones solo de ventas activas (una venta anulada no
   genera movimiento ni reversión en el libro — el ajuste de caja es solo
   arqueo, impacta_cuenta=FALSE). reserva_pagos/clase_cobros se anulan por
   DELETE (el movimiento desaparece); gasto_cuotas por nuleo de cuenta_id;
   caja_manual solo si impacta_cuenta=TRUE.';

-- ----------------------------------------------------------------------------
-- 7. v_movimientos_cuenta_detalle_sin_reversion — cuerpo de 0130 con:
--    venta_pagos solo de ventas activas + caja_manual solo impacta_cuenta.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_movimientos_cuenta_detalle_sin_reversion
WITH (security_invoker = true) AS

  -- 1. Cobros de reservas
  SELECT
    ('reserva_pago_' || rp.id)::text AS id,
    rp.club_id,
    rp.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    rp.fecha_hora AS fecha_hora,
    'reserva_pago'::text AS origen,
    CASE
      WHEN rp.tipo = 'reembolso' THEN 'Reembolso Turno'
      WHEN rp.tipo = 'sena' THEN 'Seña Turno'
      ELSE 'Cobro Turno'
    END::text AS concepto,
    COALESCE(rp.observaciones, 'Pago de turno')::text AS detalle,
    (CASE WHEN rp.tipo = 'reembolso' THEN -1 ELSE 1 END)::smallint AS signo,
    rp.monto::numeric(12,2) AS monto,
    rp.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    rp.turno_caja_id
  FROM reserva_pagos rp
  JOIN cuentas c ON c.id = rp.cuenta_id
  LEFT JOIN usuarios u ON u.id = rp.usuario_id
  WHERE rp.cuenta_id IS NOT NULL

  UNION ALL

  -- 2. Cobros de clases
  SELECT
    ('clase_cobro_' || cc.id)::text AS id,
    cc.club_id,
    cc.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    cc.fecha_hora AS fecha_hora,
    'clase_cobro'::text AS origen,
    'Cobro Clase'::text AS concepto,
    COALESCE(cc.observaciones, 'Cobro de clase')::text AS detalle,
    1::smallint AS signo,
    cc.monto::numeric(12,2) AS monto,
    cc.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    cc.turno_caja_id
  FROM clase_cobros cc
  JOIN cuentas c ON c.id = cc.cuenta_id
  LEFT JOIN usuarios u ON u.id = cc.usuario_id
  WHERE cc.cuenta_id IS NOT NULL

  UNION ALL

  -- 3. Ventas de buffet / mostrador (por cada pago en venta_pagos)
  --    0179: solo ventas activas — una venta anulada no genera línea.
  SELECT
    ('venta_pago_' || vp.id)::text AS id,
    vp.club_id,
    vp.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    vp.fecha_hora AS fecha_hora,
    'venta'::text AS origen,
    'Venta Buffet'::text AS concepto,
    COALESCE(v.observaciones, 'Venta #' || v.id || ' (' || vp.medio_pago || ')')::text AS detalle,
    1::smallint AS signo,
    vp.monto::numeric(12,2) AS monto,
    vp.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    vp.turno_caja_id
  FROM venta_pagos vp
  JOIN ventas v ON v.id = vp.venta_id AND v.activa = TRUE
  JOIN cuentas c ON c.id = vp.cuenta_id
  LEFT JOIN usuarios u ON u.id = vp.usuario_id
  WHERE vp.cuenta_id IS NOT NULL

  UNION ALL

  -- 4. Gastos directos pagados
  SELECT
    ('gasto_' || g.id)::text AS id,
    g.club_id,
    g.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    COALESCE(g.fecha_pago::timestamptz, g.fecha_gasto::timestamptz, g.fecha_alta) AS fecha_hora,
    'gasto'::text AS origen,
    COALESCE(g.categoria_nombre, 'Gasto')::text AS concepto,
    COALESCE(g.observaciones, g.proveedor, 'Gasto')::text AS detalle,
    (-1)::smallint AS signo,
    g.monto::numeric(12,2) AS monto,
    g.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    NULL::bigint AS turno_caja_id
  FROM gastos g
  JOIN cuentas c ON c.id = g.cuenta_id
  LEFT JOIN usuarios u ON u.id = g.usuario_id
  WHERE g.cuenta_id IS NOT NULL
    AND g.activo = TRUE

  UNION ALL

  -- 5. Otros ingresos cobrados
  SELECT
    ('otro_ingreso_' || oi.id)::text AS id,
    oi.club_id,
    oi.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    COALESCE(oi.fecha_cobro::timestamptz, oi.fecha::timestamptz, oi.fecha_alta) AS fecha_hora,
    'otro_ingreso'::text AS origen,
    COALESCE(oi.concepto, 'Otro Ingreso')::text AS concepto,
    oi.observaciones::text AS detalle,
    1::smallint AS signo,
    oi.monto::numeric(12,2) AS monto,
    oi.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    NULL::bigint AS turno_caja_id
  FROM otros_ingresos oi
  JOIN cuentas c ON c.id = oi.cuenta_id
  LEFT JOIN usuarios u ON u.id = oi.usuario_id
  WHERE oi.cuenta_id IS NOT NULL
    AND oi.activo = TRUE

  UNION ALL

  -- 6. Cuotas de gastos pagadas
  SELECT
    ('gasto_cuota_' || gc.id)::text AS id,
    gc.club_id,
    gc.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    COALESCE(gc.fecha_pago::timestamptz, gc.fecha_alta) AS fecha_hora,
    'gasto_cuota'::text AS origen,
    ('Pago Cuota Gasto #' || gc.gasto_id)::text AS concepto,
    ('Cuota ' || gc.numero)::text AS detalle,
    (-1)::smallint AS signo,
    gc.monto::numeric(12,2) AS monto,
    gc.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    NULL::bigint AS turno_caja_id
  FROM gasto_cuotas gc
  JOIN cuentas c ON c.id = gc.cuenta_id
  LEFT JOIN usuarios u ON u.id = gc.usuario_id
  WHERE gc.cuenta_id IS NOT NULL
    AND gc.fecha_pago IS NOT NULL

  UNION ALL

  -- 7. Movimientos manuales de caja (efectivo)
  --    0179: solo los que impactan el libro de cuentas.
  SELECT
    ('caja_manual_' || cm.id)::text AS id,
    cm.club_id,
    mcd.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    cm.fecha_hora AS fecha_hora,
    'caja_manual'::text AS origen,
    CASE
      WHEN cm.tipo = 'ajuste_positivo' THEN 'Ingreso Manual Caja'
      ELSE 'Retiro Manual Caja'
    END::text AS concepto,
    COALESCE(cm.observaciones, cm.concepto, 'Movimiento manual')::text AS detalle,
    (CASE WHEN cm.tipo = 'ajuste_positivo' THEN 1 ELSE -1 END)::smallint AS signo,
    cm.monto::numeric(12,2) AS monto,
    cm.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    cm.turno_caja_id
  FROM caja_movimientos_manuales cm
  LEFT JOIN medio_cuenta_default mcd ON mcd.club_id = cm.club_id AND mcd.medio_pago = 'efectivo'
  LEFT JOIN cuentas c ON c.id = mcd.cuenta_id
  LEFT JOIN usuarios u ON u.id = cm.usuario_id
  WHERE mcd.cuenta_id IS NOT NULL
    AND cm.impacta_cuenta = TRUE;

-- ----------------------------------------------------------------------------
-- 8. v_movimientos_cuenta_detalle — cuerpo de 0151; la rama venta_reversion
--    pasa de "cuenta NO caja-física" a "venta activa" (consistente con el
--    filtro del venta_pago: la venta anulada no genera ninguna línea).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_movimientos_cuenta_detalle
WITH (security_invoker = true) AS
  SELECT
    base.id,
    base.club_id,
    base.cuenta_id,
    base.cuenta_nombre,
    base.tipo_cuenta,
    base.fecha_hora,
    CASE
      WHEN correccion.venta_id IS NOT NULL THEN 'venta_correccion'::text
      ELSE base.origen
    END AS origen,
    CASE
      WHEN correccion.venta_id IS NOT NULL THEN 'Corrección de venta'::text
      ELSE base.concepto
    END AS concepto,
    CASE
      WHEN correccion.venta_id IS NOT NULL
        THEN ('Corrección de venta #' || correccion.venta_id || ' · ' || COALESCE(base.detalle, ''))::text
      ELSE base.detalle
    END AS detalle,
    base.signo,
    base.monto,
    base.usuario_id,
    base.usuario_nombre,
    base.usuario_rol,
    base.turno_caja_id
  FROM public.v_movimientos_cuenta_detalle_sin_reversion base
  LEFT JOIN LATERAL (
    SELECT vc.venta_id
    FROM public.venta_pagos vp
    JOIN public.ventas_correcciones vc
      ON vc.venta_reemplazo_id = vp.venta_id
     AND vc.club_id = vp.club_id
    WHERE base.origen = 'venta'
      AND base.id = ('venta_pago_' || vp.id)::text
    ORDER BY vc.id DESC
    LIMIT 1
  ) correccion ON TRUE

  UNION ALL
  SELECT
    ('transferencia_origen_' || tr.id)::text,
    tr.club_id,
    tr.cuenta_origen_id,
    c.nombre,
    c.tipo,
    tr.fecha_hora,
    'transferencia_origen'::text,
    'Transferencia enviada'::text,
    COALESCE(tr.concepto, tr.observaciones, 'Transferencia')::text,
    (-1)::smallint,
    tr.monto::numeric(12,2),
    tr.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text,
    u.rol,
    NULL::bigint
  FROM public.transferencias tr
  JOIN public.cuentas c ON c.id = tr.cuenta_origen_id AND c.club_id = tr.club_id
  LEFT JOIN public.usuarios u ON u.id = tr.usuario_id

  UNION ALL
  SELECT
    ('transferencia_destino_' || tr.id)::text,
    tr.club_id,
    tr.cuenta_destino_id,
    c.nombre,
    c.tipo,
    tr.fecha_hora,
    'transferencia_destino'::text,
    'Transferencia recibida'::text,
    COALESCE(tr.concepto, tr.observaciones, 'Transferencia')::text,
    1::smallint,
    tr.monto::numeric(12,2),
    tr.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text,
    u.rol,
    NULL::bigint
  FROM public.transferencias tr
  JOIN public.cuentas c ON c.id = tr.cuenta_destino_id AND c.club_id = tr.club_id
  LEFT JOIN public.usuarios u ON u.id = tr.usuario_id

  UNION ALL
  SELECT
    ('venta_reversion_' || vpr.id)::text,
    vpr.club_id,
    vpr.cuenta_id,
    c.nombre,
    c.tipo,
    vpr.fecha_hora,
    CASE
      WHEN vc.venta_reemplazo_id IS NOT NULL THEN 'venta_correccion'::text
      ELSE 'venta_reversion'::text
    END,
    CASE
      WHEN vc.venta_reemplazo_id IS NOT NULL THEN 'Corrección de venta'::text
      ELSE 'Reversión venta'::text
    END,
    CASE
      WHEN vc.venta_reemplazo_id IS NOT NULL
        THEN ('Corrección de venta #' || vpr.venta_id || ' (' || vpr.medio_pago || ')')::text
      ELSE ('Anulación de venta #' || vpr.venta_id || ' (' || vpr.medio_pago || ')')::text
    END,
    (-1)::smallint,
    vpr.monto::numeric(12,2),
    vpr.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text,
    u.rol,
    vpp.turno_caja_id
  FROM public.venta_pagos_reversiones vpr
  JOIN public.ventas v ON v.id = vpr.venta_id AND v.activa = TRUE
  JOIN public.cuentas c ON c.id = vpr.cuenta_id
  LEFT JOIN public.venta_pagos vpp ON vpp.id = vpr.venta_pago_id
  LEFT JOIN public.usuarios u ON u.id = vpr.usuario_id
  LEFT JOIN public.ventas_correcciones vc
    ON vc.venta_id = vpr.venta_id AND vc.club_id = vpr.club_id
  WHERE vpr.cuenta_id IS NOT NULL;

GRANT SELECT ON public.v_movimientos_cuenta_detalle TO authenticated;

-- ----------------------------------------------------------------------------
-- 9. fn_transferencias_dia — la pantalla "Transferencias" pasa a listar
--    TODO lo que toca cuentas bancarias/billeteras (es_caja_fisica=FALSE),
--    no solo cobros con medio_pago='transferencia'. Motivo real: en los
--    clubes el medio es una etiqueta y la CUENTA es la que recibe la plata
--    (un cobro "mp" puede ir a Brubank, Galicia, MP cache, etc.). Antes un
--    cobro mp→Brubank aparecía en Movimientos de cuenta pero NO en
--    Transferencias → imposible conciliar esa cuenta.
--
--    Se mantiene `medio_pago='transferencia'` como condición ALTERNATIVA
--    para no perder cobros viejos que tengan cuenta_id NULL.
--
--    Además:
--      - Ventas se listan por venta_pagos (granularidad real por pago,
--        consistente con v_movimientos_cuenta; antes usaba ventas.cuenta_id
--        que solo refleja un pago).
--      - Nueva rama de reversiones (monto NEGATIVO) para trazabilidad de
--        anulaciones en la conciliación.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_transferencias_dia(
  p_desde DATE,
  p_hasta DATE
)
RETURNS TABLE (
  id               TEXT,
  fecha_hora       TIMESTAMPTZ,
  origen           TEXT,
  nombre           TEXT,
  quien_transfirio TEXT,
  monto            NUMERIC,
  cuenta_id        BIGINT
)
LANGUAGE sql
SECURITY INVOKER
SET search_path = public
STABLE
AS $$
  WITH bounds AS (
    SELECT
      (p_desde::timestamp       AT TIME ZONE 'America/Argentina/Buenos_Aires') AS desde_ts,
      ((p_hasta + 1)::timestamp AT TIME ZONE 'America/Argentina/Buenos_Aires') AS hasta_ts
  )
  -- 1. Turnos (reserva_pagos), excluye reembolsos.
  --    Visible si va a cuenta no-efectivo O si es medio transferencia
  --    (legacy sin cuenta).
  SELECT
    'turno:' || rp.id::text,
    rp.fecha_hora,
    'turno'::text,
    COALESCE(j.nombre, rj.nombre_libre, 'Invitado'),
    rp.observaciones,
    rp.monto::numeric,
    rp.cuenta_id
  FROM reserva_pagos rp
  CROSS JOIN bounds b
  LEFT JOIN cuentas c          ON c.id = rp.cuenta_id
  LEFT JOIN jugadores j        ON j.id  = rp.jugador_id
  LEFT JOIN reserva_jugadores rj ON rj.id = rp.reserva_jugador_id
  WHERE rp.tipo <> 'reembolso'
    AND (c.es_caja_fisica = FALSE OR rp.medio_pago = 'transferencia')
    AND rp.fecha_hora >= b.desde_ts
    AND rp.fecha_hora <  b.hasta_ts

  UNION ALL
  -- 2. Ventas de mostrador — por PAGO (venta_pagos), solo ventas activas.
  --    Antes leía ventas.cuenta_id/medio_pago (un solo pago por venta);
  --    ahora cada pago aparece con su cuenta real, igual que el libro mayor.
  SELECT
    'venta:' || vp.id::text,
    vp.fecha_hora,
    'venta'::text,
    'Venta mostrador'::text,
    NULL::text,
    vp.monto::numeric,
    vp.cuenta_id
  FROM venta_pagos vp
  CROSS JOIN bounds b
  LEFT JOIN cuentas c ON c.id = vp.cuenta_id
  JOIN ventas v        ON v.id = vp.venta_id AND v.activa = TRUE
  WHERE (c.es_caja_fisica = FALSE OR vp.medio_pago = 'transferencia')
    AND vp.fecha_hora >= b.desde_ts
    AND vp.fecha_hora <  b.hasta_ts

  UNION ALL
  -- 3. Cobros de clase
  SELECT
    'clase:' || cc.id::text,
    cc.fecha_hora,
    'clase'::text,
    'Cobro de clase'::text,
    NULL::text,
    cc.monto::numeric,
    cc.cuenta_id
  FROM clase_cobros cc
  CROSS JOIN bounds b
  LEFT JOIN cuentas c ON c.id = cc.cuenta_id
  WHERE (c.es_caja_fisica = FALSE OR cc.medio_pago = 'transferencia')
    AND cc.fecha_hora >= b.desde_ts
    AND cc.fecha_hora <  b.hasta_ts

  UNION ALL
  -- 4. Reversiones de pagos (anulaciones de venta). Monto NEGATIVO: la
  --    plata "salió" de la cuenta → trazabilidad en conciliación.
  SELECT
    'venta-rev:' || vpr.id::text,
    vpr.fecha_hora,
    'venta'::text,
    'Reversión venta #' || vpr.venta_id::text,
    NULL::text,
    (-1 * vpr.monto)::numeric,
    vpr.cuenta_id
  FROM venta_pagos_reversiones vpr
  CROSS JOIN bounds b
  LEFT JOIN cuentas c ON c.id = vpr.cuenta_id
  WHERE (c.es_caja_fisica = FALSE OR vpr.medio_pago = 'transferencia')
    AND vpr.fecha_hora >= b.desde_ts
    AND vpr.fecha_hora <  b.hasta_ts

  ORDER BY fecha_hora DESC;
$$;

GRANT EXECUTE ON FUNCTION fn_transferencias_dia(DATE, DATE) TO authenticated;

COMMIT;

-- ============================================================================
-- Fin de la migración 0179_limpieza_anulaciones_libro_cuentas.sql
-- ============================================================================

-- ============================================================================
-- VERIFICACIONES POST-MIGRACIÓN — CORRER MANUALMENTE
-- ============================================================================
-- (a) Las 8 ventas anuladas de Signo/Domo ya NO aparecen en
--     v_movimientos_cuenta_detalle (ni su venta_pago ni el ajuste).
-- (b) v_cuentas_saldo de cada cuenta queda INALTERADO vs antes del fix en
--     neto (los +X y −X se anulaban; ahora simplemente no aparecen).
--     EXCEPCIÓN esperada: cobros de turno/clase anulados con caja cerrada
--     que hubieran generado ajuste — esos SÍ corrigen el saldo (antes
--     restaban dos veces).
-- (c) fn_transferencias_dia muestra 'venta-rev:N' negativos para las
--     ventas anuladas por transferencia (DOMO #172/#173).
-- (d) Un ajuste manual nuevo (Registrar movimiento) sigue impactando la
--     cuenta (impacta_cuenta defaults TRUE).
