-- ============================================================================
-- Migración 0204: Anti-duplicados de cobros + anulación de pagos desde
-- Movimientos de Cuentas.
--
-- 1) Triggers BEFORE INSERT en buffet_mesa_cobros, clase_cobros y
--    reserva_pagos: si el MISMO usuario registra un cobro idéntico
--    (misma entidad, mismo monto, mismo medio/cuenta) hace menos de 60
--    segundos, se rechaza con un mensaje claro. Cubre doble click,
--    reintentos de red y submits duplicados en TODOS los RPCs que
--    insertan en esas tablas (fn_cobrar_mesa, fn_cobrar_clase,
--    fn_cobrar_alumno_clase*, fn_cobrar_persona_turno, fn_cobrar_reserva)
--    sin cambiar ninguna firma. Solo aplica a cobros manuales
--    (usuario_id NOT NULL): los inserts del sistema/webhook MP no se tocan.
--    Las ventas ya tienen clave_idempotencia (0203).
--
-- 2) fn_anular_cobro(p_origen, p_id, p_motivo): anula UN cobro individual
--    desde Movimientos de Cuentas. Orígenes: 'mesa_cobro', 'venta_pago',
--    'reserva_pago', 'clase_cobro'. Mismas reglas que el resto del sistema:
--    vendedor/admin; si el cobro entró a una caja ya cerrada → solo admin
--    + motivo obligatorio + ajuste compensatorio en la caja abierta;
--    snapshot de auditoría siempre. reserva_pago y clase_cobro delegan en
--    fn_eliminar_pago_reserva / fn_borrar_cobro_clase (0180).
-- ============================================================================

BEGIN;

-- ── 1. Triggers anti-duplicado ───────────────────────────────────────────────
-- Mensaje único para que el frontend lo muestre tal cual.

CREATE OR REPLACE FUNCTION public.fn_guard_cobro_duplicado()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_duplicado BOOLEAN := FALSE;
BEGIN
  -- Solo cobros cargados por un usuario del club (manuales). Los inserts
  -- del sistema (webhook MP, seeds, backfills) tienen usuario_id NULL.
  IF NEW.usuario_id IS NULL THEN
    RETURN NEW;
  END IF;

  IF TG_TABLE_NAME = 'buffet_mesa_cobros' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.buffet_mesa_cobros
      WHERE mesa_id = NEW.mesa_id
        AND usuario_id = NEW.usuario_id
        AND monto = NEW.monto
        AND medio_pago = NEW.medio_pago
        AND cuenta_id IS NOT DISTINCT FROM NEW.cuenta_id
        AND fecha_hora > NOW() - INTERVAL '60 seconds'
        AND id IS DISTINCT FROM NEW.id
    ) INTO v_duplicado;
  ELSIF TG_TABLE_NAME = 'clase_cobros' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.clase_cobros
      WHERE clase_id = NEW.clase_id
        AND fecha = NEW.fecha
        AND usuario_id = NEW.usuario_id
        AND monto = NEW.monto
        AND medio_pago = NEW.medio_pago
        AND clase_alumno_id IS NOT DISTINCT FROM NEW.clase_alumno_id
        AND fecha_hora > NOW() - INTERVAL '60 seconds'
        AND id IS DISTINCT FROM NEW.id
    ) INTO v_duplicado;
  ELSIF TG_TABLE_NAME = 'reserva_pagos' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.reserva_pagos
      WHERE reserva_id = NEW.reserva_id
        AND COALESCE(reserva_jugador_id, -1) = COALESCE(NEW.reserva_jugador_id, -1)
        AND usuario_id = NEW.usuario_id
        AND monto = NEW.monto
        AND medio_pago = NEW.medio_pago
        AND fecha_hora > NOW() - INTERVAL '60 seconds'
        AND id IS DISTINCT FROM NEW.id
    ) INTO v_duplicado;
  END IF;

  IF v_duplicado THEN
    RAISE EXCEPTION
      'Posible cobro duplicado: ya registraste un cobro idéntico hace menos de un minuto. Si es un cobro distinto, esperá unos segundos y volvé a intentar.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_cobro_dup_mesa ON public.buffet_mesa_cobros;
CREATE TRIGGER trg_guard_cobro_dup_mesa
  BEFORE INSERT ON public.buffet_mesa_cobros
  FOR EACH ROW EXECUTE FUNCTION public.fn_guard_cobro_duplicado();

DROP TRIGGER IF EXISTS trg_guard_cobro_dup_clase ON public.clase_cobros;
CREATE TRIGGER trg_guard_cobro_dup_clase
  BEFORE INSERT ON public.clase_cobros
  FOR EACH ROW EXECUTE FUNCTION public.fn_guard_cobro_duplicado();

DROP TRIGGER IF EXISTS trg_guard_cobro_dup_reserva ON public.reserva_pagos;
CREATE TRIGGER trg_guard_cobro_dup_reserva
  BEFORE INSERT ON public.reserva_pagos
  FOR EACH ROW EXECUTE FUNCTION public.fn_guard_cobro_duplicado();

-- ── 2. fn_anular_cobro — anular UN cobro individual ──────────────────────────
CREATE OR REPLACE FUNCTION public.fn_anular_cobro(
  p_origen TEXT,            -- 'mesa_cobro' | 'venta_pago' | 'reserva_pago' | 'clase_cobro'
  p_id BIGINT,
  p_motivo TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := public.current_club_id();
  v_rol TEXT := public.current_user_rol();
  v_cobro RECORD;
  v_venta_activa BOOLEAN;
  v_caja_cerrada BOOLEAN := FALSE;
  v_entro_al_cajon BOOLEAN := FALSE;
  v_caja_abierta BIGINT;
  v_mesa_nombre TEXT;
BEGIN
  IF v_club_id IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF v_rol NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para anular cobros.';
  END IF;
  IF p_origen NOT IN ('mesa_cobro', 'venta_pago', 'reserva_pago', 'clase_cobro') THEN
    RAISE EXCEPTION 'Origen inválido: %', p_origen;
  END IF;

  -- Orígenes con RPC propia (tienen recalculo de cuotas/estados):
  IF p_origen = 'reserva_pago' THEN
    PERFORM public.fn_eliminar_pago_reserva(p_id, p_motivo);
    RETURN jsonb_build_object('ok', TRUE, 'origen', p_origen, 'id', p_id);
  END IF;
  IF p_origen = 'clase_cobro' THEN
    PERFORM public.fn_borrar_cobro_clase(p_id, p_motivo);
    RETURN jsonb_build_object('ok', TRUE, 'origen', p_origen, 'id', p_id);
  END IF;

  -- ── mesa_cobro y venta_pago: no tienen RPC de borrado individual ──
  IF p_origen = 'mesa_cobro' THEN
    SELECT * INTO v_cobro
    FROM public.buffet_mesa_cobros
    WHERE id = p_id AND club_id = v_club_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El cobro no existe o no pertenece a tu club.';
    END IF;
    SELECT nombre INTO v_mesa_nombre
    FROM public.buffet_mesas WHERE id = v_cobro.mesa_id;

    IF v_cobro.turno_caja_id IS NOT NULL THEN
      SELECT cerrada_en IS NOT NULL INTO v_caja_cerrada
      FROM public.turnos_caja WHERE id = v_cobro.turno_caja_id;
      v_caja_cerrada := COALESCE(v_caja_cerrada, FALSE);
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.cuentas c
      WHERE c.id = v_cobro.cuenta_id AND c.club_id = v_club_id
        AND c.es_caja_fisica = TRUE
    ) INTO v_entro_al_cajon;
    IF NOT v_entro_al_cajon AND v_cobro.cuenta_id IS NULL
       AND v_cobro.medio_pago = 'efectivo' THEN
      v_entro_al_cajon := TRUE;
    END IF;

    IF v_caja_cerrada THEN
      IF v_rol <> 'admin' THEN
        RAISE EXCEPTION 'Este cobro ya fue cerrado en caja. Solo un administrador puede anularlo, indicando el motivo.';
      END IF;
      IF NULLIF(BTRIM(COALESCE(p_motivo, '')), '') IS NULL THEN
        RAISE EXCEPTION 'Indicá el motivo de la anulación.';
      END IF;
      IF v_entro_al_cajon THEN
        v_caja_abierta := public.current_club_caja_abierta();
        IF v_caja_abierta IS NULL THEN
          RAISE EXCEPTION 'No hay caja abierta para registrar la anulación del cobro.';
        END IF;
        INSERT INTO public.caja_movimientos_manuales (
          club_id, turno_caja_id, tipo, monto, concepto, observaciones,
          usuario_id, impacta_cuenta
        ) VALUES (
          v_club_id, v_caja_abierta, 'ajuste_negativo', v_cobro.monto,
          'Anulación de abono de mesa (' || COALESCE(v_mesa_nombre, '#' || v_cobro.mesa_id::TEXT) || ')',
          BTRIM(p_motivo), auth.uid(), FALSE
        );
      END IF;
    END IF;

    -- Auditoría: snapshot del cobro antes de borrarlo.
    INSERT INTO public.buffet_mesa_cobros_correcciones (
      club_id, mesa_id, mesa_cobro_id, motivo, snapshot_cobro,
      monto, medio_pago, cuenta_id, turno_caja_id, usuario_id
    ) VALUES (
      v_club_id, v_cobro.mesa_id, v_cobro.id,
      'Anulación de cobro' || COALESCE(' · ' || BTRIM(p_motivo), ''),
      to_jsonb(v_cobro),
      v_cobro.monto, v_cobro.medio_pago, v_cobro.cuenta_id,
      v_cobro.turno_caja_id, auth.uid()
    );

    DELETE FROM public.buffet_mesa_cobros WHERE id = v_cobro.id;
    RETURN jsonb_build_object(
      'ok', TRUE, 'origen', p_origen, 'id', p_id, 'monto', v_cobro.monto
    );
  END IF;

  -- p_origen = 'venta_pago'
  SELECT * INTO v_cobro
  FROM public.venta_pagos
  WHERE id = p_id AND club_id = v_club_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El pago no existe o no pertenece a tu club.';
  END IF;

  SELECT activa INTO v_venta_activa
  FROM public.ventas WHERE id = v_cobro.venta_id;
  IF v_venta_activa IS DISTINCT FROM TRUE THEN
    RAISE EXCEPTION 'No se puede anular un pago de una venta anulada.';
  END IF;

  IF v_cobro.turno_caja_id IS NOT NULL THEN
    SELECT cerrada_en IS NOT NULL INTO v_caja_cerrada
    FROM public.turnos_caja WHERE id = v_cobro.turno_caja_id;
    v_caja_cerrada := COALESCE(v_caja_cerrada, FALSE);
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.cuentas c
    WHERE c.id = v_cobro.cuenta_id AND c.club_id = v_club_id
      AND c.es_caja_fisica = TRUE
  ) INTO v_entro_al_cajon;
  IF NOT v_entro_al_cajon AND v_cobro.cuenta_id IS NULL
     AND v_cobro.medio_pago = 'efectivo' THEN
    v_entro_al_cajon := TRUE;
  END IF;

  IF v_caja_cerrada THEN
    IF v_rol <> 'admin' THEN
      RAISE EXCEPTION 'Este pago ya fue cerrado en caja. Solo un administrador puede anularlo, indicando el motivo.';
    END IF;
    IF NULLIF(BTRIM(COALESCE(p_motivo, '')), '') IS NULL THEN
      RAISE EXCEPTION 'Indicá el motivo de la anulación.';
    END IF;
    IF v_entro_al_cajon THEN
      v_caja_abierta := public.current_club_caja_abierta();
      IF v_caja_abierta IS NULL THEN
        RAISE EXCEPTION 'No hay caja abierta para registrar la anulación del pago.';
      END IF;
      INSERT INTO public.caja_movimientos_manuales (
        club_id, turno_caja_id, tipo, monto, concepto, observaciones,
        usuario_id, impacta_cuenta
      ) VALUES (
        v_club_id, v_caja_abierta, 'ajuste_negativo', v_cobro.monto,
        'Anulación de pago de venta #' || v_cobro.venta_id,
        BTRIM(p_motivo), auth.uid(), FALSE
      );
    END IF;
  END IF;

  -- Auditoría: snapshot del pago antes de borrarlo.
  INSERT INTO public.venta_pagos_correcciones (
    club_id, venta_id, venta_pago_id, motivo, snapshot_pago,
    monto, medio_pago, cuenta_id, turno_caja_id, usuario_id
  ) VALUES (
    v_club_id, v_cobro.venta_id, v_cobro.id,
    'Anulación de pago' || COALESCE(' · ' || BTRIM(p_motivo), ''),
    to_jsonb(v_cobro),
    v_cobro.monto, v_cobro.medio_pago, v_cobro.cuenta_id,
    v_cobro.turno_caja_id, auth.uid()
  );

  DELETE FROM public.venta_pagos WHERE id = v_cobro.id;
  RETURN jsonb_build_object(
    'ok', TRUE, 'origen', p_origen, 'id', p_id, 'monto', v_cobro.monto
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_anular_cobro(TEXT, BIGINT, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_anular_cobro(TEXT, BIGINT, TEXT) FROM PUBLIC;

COMMENT ON FUNCTION public.fn_anular_cobro(TEXT, BIGINT, TEXT) IS
  'Anula UN cobro individual (abono de mesa, pago de venta, pago de
   turno o cobro de clase) desde Movimientos de Cuentas. Admin/vendedor;
   caja cerrada → solo admin + motivo + ajuste compensatorio en caja
   abierta. Auditoría en *_correcciones. 0204.';

-- ── 3. Idempotencia de cortesías ─────────────────────────────────────────────
-- El cierre 100% cortesía de mostrador y el registro manual desde
-- Inventario → Cortesías llaman a fn_registrar_cortesia, que no pasa por
-- fn_cerrar_venta: sin clave, un retry duplicaba la cortesía y descontaba
-- stock dos veces.

ALTER TABLE public.cortesias
  ADD COLUMN IF NOT EXISTS clave_idempotencia TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_cortesias_clave_idempotencia
  ON public.cortesias(club_id, clave_idempotencia)
  WHERE clave_idempotencia IS NOT NULL;

DROP FUNCTION IF EXISTS public.fn_registrar_cortesia(JSONB, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.fn_registrar_cortesia(
  p_items JSONB,
  p_entregado_por TEXT,
  p_observaciones TEXT DEFAULT NULL,
  p_clave_idempotencia TEXT DEFAULT NULL
)
RETURNS cortesias
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_cortesia cortesias;
  v_item JSONB;
  v_producto_id BIGINT;
  v_cantidad INT;
  v_producto productos;
  v_stock_actual INT;
  v_costo_unit NUMERIC(12,2);
  v_subtotal NUMERIC(12,2);
  v_costo_total NUMERIC(12,2) := 0;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF NOT has_user_permission('inventario', 'editar')
     AND NOT has_user_permission('configuracion', 'editar')
     AND current_user_rol() NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para registrar cortesías.';
  END IF;

  -- Idempotencia (0204): un retry/doble submit con la misma clave
  -- devuelve la cortesía ya registrada en vez de duplicar el descuento
  -- de stock.
  IF p_clave_idempotencia IS NOT NULL THEN
    SELECT * INTO v_cortesia
    FROM public.cortesias
    WHERE club_id = v_club_id AND clave_idempotencia = p_clave_idempotencia;
    IF FOUND THEN
      RETURN v_cortesia;
    END IF;
  END IF;

  IF p_entregado_por IS NULL OR LENGTH(TRIM(p_entregado_por)) = 0 THEN
    RAISE EXCEPTION 'Indicá quién entrega la cortesía.';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'La cortesía tiene que tener al menos un producto.';
  END IF;

  -- Validar y bloquear TODOS los productos antes de escribir nada
  -- (evita descargas parciales si el segundo producto no tiene stock).
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_producto_id := (v_item->>'producto_id')::BIGINT;
    v_cantidad := (v_item->>'cantidad')::INT;

    IF v_producto_id IS NULL OR v_cantidad IS NULL OR v_cantidad <= 0 THEN
      RAISE EXCEPTION 'Cada item necesita producto_id y una cantidad mayor a 0.';
    END IF;

    SELECT * INTO v_producto
    FROM productos
    WHERE id = v_producto_id AND club_id = v_club_id AND activo = TRUE
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'El producto % no existe, está inactivo o no es de tu club.', v_producto_id;
    END IF;

    SELECT COALESCE(SUM(cantidad), 0)::INT INTO v_stock_actual
    FROM movimientos_stock
    WHERE producto_id = v_producto_id;

    IF v_stock_actual < v_cantidad THEN
      RAISE EXCEPTION
        'Stock insuficiente para "%": hay %, se piden %.',
        v_producto.nombre, v_stock_actual, v_cantidad;
    END IF;
  END LOOP;

  -- Cabecera
  INSERT INTO cortesias (club_id, entregado_por, observaciones, usuario_id, costo_total, clave_idempotencia)
  VALUES (v_club_id, TRIM(p_entregado_por), NULLIF(TRIM(COALESCE(p_observaciones, '')), ''), v_usuario_id, 0, p_clave_idempotencia)
  RETURNING * INTO v_cortesia;

  -- Items + movimientos de stock
  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_producto_id := (v_item->>'producto_id')::BIGINT;
    v_cantidad := (v_item->>'cantidad')::INT;

    SELECT * INTO v_producto
    FROM productos
    WHERE id = v_producto_id AND club_id = v_club_id;

    v_costo_unit := v_producto.costo;
    v_subtotal := COALESCE(v_costo_unit, 0) * v_cantidad;
    v_costo_total := v_costo_total + v_subtotal;

    INSERT INTO cortesia_items (
      club_id, cortesia_id, producto_id, producto_nombre,
      cantidad, costo_unitario, subtotal
    ) VALUES (
      v_club_id, v_cortesia.id, v_producto_id, v_producto.nombre,
      v_cantidad, v_costo_unit, v_subtotal
    );

    INSERT INTO movimientos_stock (
      club_id, producto_id, cantidad, fuente, cortesia_id,
      observaciones, usuario_id
    ) VALUES (
      v_club_id, v_producto_id, -v_cantidad, 'cortesia', v_cortesia.id,
      'Cortesía entregada por ' || TRIM(p_entregado_por), v_usuario_id
    );
  END LOOP;

  UPDATE cortesias SET costo_total = v_costo_total WHERE id = v_cortesia.id
  RETURNING * INTO v_cortesia;

  RETURN v_cortesia;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_registrar_cortesia(JSONB, TEXT, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.fn_registrar_cortesia(JSONB, TEXT, TEXT, TEXT) IS
  'Registra una cortesía de inventario: valida stock de todos los items, descuenta con fuente=cortesia y guarda costo snapshot. Atómica. p_clave_idempotencia evita duplicados por retry (0204). 0185 + 0204.';

COMMIT;

NOTIFY pgrst, 'reload schema';
