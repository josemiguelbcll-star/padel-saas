-- ============================================================================
-- 0188_abonos_mesas_buffet.sql
--
-- Problema: los consumos de una mesa buffet solo se volvían "plata" al
-- CERRAR la mesa (fn_cerrar_venta por el total). Si la mesa quedaba
-- abierta o se pagaba en parte, el cobro no existía para la caja:
-- el arqueo, el libro de cuentas y los informes no lo veían hasta el
-- cierre — y si la mesa se cerraba otro día (o nunca), la plata cobrada
-- quedaba invisible o caía en la caja equivocada.
--
-- Solución (mismo modelo que turnos/clases):
--   1. buffet_mesa_cobros — cada abono sobre una mesa ABIERTA impacta
--      caja y cuentas EN EL MOMENTO (turno_caja_id + cuenta_id propios,
--      igual que reserva_pagos / clase_cobros / venta_pagos).
--   2. fn_cobrar_mesa      — registra un abono (monto <= saldo pendiente).
--   3. fn_anular_cobro_mesa— anula un abono (solo si su caja sigue
--      abierta; con caja cerrada el arqueo ya lo contó → error).
--   4. fn_cerrar_venta_mesa— cierra la mesa: venta por el TOTAL de
--      consumos, venta_items completo, pero venta_pagos SOLO por el
--      saldo restante (los abonos ya están en buffet_mesa_cobros →
--      no hay doble conteo). Mesa queda cobrada → se puede cerrar.
--   5. fn_quitar_consumo_mesa — guard: no se puede bajar el total de la
--      mesa por debajo de lo ya cobrado.
--   6. Cableado del libro mayor:
--      - fn_cerrar_caja            → mesa_cobros suman al esperado.
--      - v_movimientos_cuenta      → saldo de cuentas.
--      - v_movimientos_cuenta_detalle_sin_reversion → auditoría.
--      - fn_transferencias_dia     → cobros a cuentas no-efectivo.
--
-- Anulación de venta: NO revierte los abonos (decisión de producto —
-- el dinero ya entró; si hay que devolverlo se hace con un movimiento
-- manual). Los venta_pagos del saldo restante SÍ se revierten por el
-- flujo normal de fn_anular_venta.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. Tabla buffet_mesa_cobros
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.buffet_mesa_cobros (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id) ON DELETE CASCADE,
  mesa_id BIGINT NOT NULL REFERENCES public.buffet_mesas(id) ON DELETE CASCADE,
  -- Se completa al cerrar la mesa (los abonos se registran antes de que
  -- exista la venta). Permite cruzar informe ↔ venta en reportes.
  venta_id BIGINT REFERENCES public.ventas(id) ON DELETE SET NULL,
  monto DECIMAL(12,2) NOT NULL CHECK (monto > 0),
  medio_pago VARCHAR(30) NOT NULL
    CHECK (medio_pago IN ('efectivo','transferencia','mp','tarjeta','cuenta_corriente','otro')),
  cuenta_id BIGINT REFERENCES public.cuentas(id) ON DELETE SET NULL,
  turno_caja_id BIGINT REFERENCES public.turnos_caja(id) ON DELETE SET NULL,
  jugador_id BIGINT REFERENCES public.jugadores(id) ON DELETE SET NULL,
  usuario_id UUID REFERENCES public.usuarios(id) ON DELETE SET NULL,
  observaciones TEXT,
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mesa_cobros_club_fecha
  ON public.buffet_mesa_cobros(club_id, fecha_hora);
CREATE INDEX IF NOT EXISTS idx_mesa_cobros_mesa
  ON public.buffet_mesa_cobros(mesa_id);
CREATE INDEX IF NOT EXISTS idx_mesa_cobros_turno
  ON public.buffet_mesa_cobros(turno_caja_id)
  WHERE turno_caja_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mesa_cobros_cuenta
  ON public.buffet_mesa_cobros(cuenta_id)
  WHERE cuenta_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_mesa_cobros_venta
  ON public.buffet_mesa_cobros(venta_id)
  WHERE venta_id IS NOT NULL;

COMMENT ON TABLE public.buffet_mesa_cobros IS
  'Abonos/cobros parciales sobre mesas de buffet ABIERTAS (0188). Cada
   fila impacta caja (turno_caja_id cuando la cuenta es caja física) y
   cuentas en el momento del cobro — igual que reserva_pagos. Al cerrar
   la mesa, venta_pagos solo registra el saldo restante y venta_id se
   backfillea acá para trazabilidad.';

ALTER TABLE public.buffet_mesa_cobros ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "mesa_cobros_select" ON public.buffet_mesa_cobros;
CREATE POLICY "mesa_cobros_select"
ON public.buffet_mesa_cobros FOR SELECT TO authenticated
USING (club_id = current_club_id() OR current_user_is_plataforma_admin());
-- INSERT/DELETE solo vía RPCs (SECURITY DEFINER) → sin policies de
-- escritura (mismo patrón que ventas: la mutación es atómica server-side).

GRANT SELECT ON public.buffet_mesa_cobros TO authenticated;

-- Mismo resolver de cuenta que el resto de los movimientos de plata:
-- si cuenta_id viene NULL, default del medio o caja física para efectivo.
DROP TRIGGER IF EXISTS trg_resolver_cuenta ON public.buffet_mesa_cobros;
CREATE TRIGGER trg_resolver_cuenta
  BEFORE INSERT ON public.buffet_mesa_cobros
  FOR EACH ROW EXECUTE FUNCTION public.fn_resolver_cuenta_por_medio();

-- ============================================================================
-- 2. Helpers internos
-- ============================================================================
-- Total de consumos de una mesa a precios actuales.
CREATE OR REPLACE FUNCTION public.fn_mesa_total_consumos(p_mesa_id BIGINT)
RETURNS DECIMAL(12,2)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(SUM(p.precio * mc.cantidad), 0)::DECIMAL(12,2)
  FROM public.buffet_mesa_consumos mc
  JOIN public.productos p ON p.id = mc.producto_id
  WHERE mc.mesa_id = p_mesa_id;
$$;

-- Total ya cobrado (abonos) de una mesa.
CREATE OR REPLACE FUNCTION public.fn_mesa_total_cobrado(p_mesa_id BIGINT)
RETURNS DECIMAL(12,2)
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT COALESCE(SUM(monto), 0)::DECIMAL(12,2)
  FROM public.buffet_mesa_cobros
  WHERE mesa_id = p_mesa_id;
$$;

-- ============================================================================
-- 3. fn_cobrar_mesa — registrar un abono sobre una mesa abierta
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_cobrar_mesa(
  p_mesa_id BIGINT,
  p_monto DECIMAL,
  p_medio_pago VARCHAR DEFAULT NULL,
  p_cuenta_id BIGINT DEFAULT NULL,
  p_jugador_id BIGINT DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL
)
RETURNS public.buffet_mesa_cobros
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := public.current_club_id();
  v_usuario_id UUID := auth.uid();
  v_mesa public.buffet_mesas;
  v_total DECIMAL(12,2);
  v_cobrado DECIMAL(12,2);
  v_pendiente DECIMAL(12,2);
  v_cuenta_id BIGINT;
  v_es_caja BOOLEAN := FALSE;
  v_medio VARCHAR(30);
  v_turno_caja_id BIGINT;
  v_cobro public.buffet_mesa_cobros;
BEGIN
  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF NOT has_user_permission('mostrador', 'editar') THEN
    RAISE EXCEPTION 'No tenés permiso para cobrar en mesas.';
  END IF;
  IF p_monto IS NULL OR p_monto <= 0 THEN
    RAISE EXCEPTION 'El monto del cobro debe ser mayor a 0.';
  END IF;

  -- Lock de la mesa: serializa abonos contra cargos/quites/cierre.
  SELECT * INTO v_mesa
  FROM public.buffet_mesas
  WHERE id = p_mesa_id AND club_id = v_club_id AND abierta = TRUE
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La mesa no existe, no pertenece a tu club o ya está cerrada.';
  END IF;

  v_total := public.fn_mesa_total_consumos(p_mesa_id);
  v_cobrado := public.fn_mesa_total_cobrado(p_mesa_id);
  v_pendiente := v_total - v_cobrado;

  IF v_total <= 0 THEN
    RAISE EXCEPTION 'La mesa no tiene consumos para cobrar.';
  END IF;
  IF p_monto > v_pendiente + 0.01 THEN
    RAISE EXCEPTION 'El cobro ($%) supera el saldo pendiente de la mesa ($%).',
      p_monto, v_pendiente;
  END IF;

  -- ── Resolver cuenta y medio ──────────────────────────────────────
  -- Cuenta explícita → el medio se deduce de su tipo (regla del modelo
  -- "medio = cómo pagó, cuenta = dónde quedó", espejo de cuentaMedios.ts).
  IF p_cuenta_id IS NOT NULL THEN
    SELECT c.id, c.es_caja_fisica,
           CASE c.tipo
             WHEN 'efectivo' THEN 'efectivo'
             WHEN 'billetera' THEN 'mp'
             WHEN 'banco' THEN 'transferencia'
             ELSE 'otro'
           END
      INTO v_cuenta_id, v_es_caja, v_medio
    FROM public.cuentas c
    WHERE c.id = p_cuenta_id AND c.club_id = v_club_id AND c.activa = TRUE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'La cuenta indicada no existe, no pertenece a tu club o está inactiva.';
    END IF;
  ELSE
    IF p_medio_pago IS NULL THEN
      RAISE EXCEPTION 'Elegí un medio de pago o una cuenta para el cobro.';
    END IF;
    v_medio := p_medio_pago;
    -- Mismo fallback que fn_cerrar_venta: default del medio; para
    -- efectivo, la caja física del club si no hay default.
    SELECT mcd.cuenta_id, c.es_caja_fisica
      INTO v_cuenta_id, v_es_caja
    FROM public.medio_cuenta_default mcd
    JOIN public.cuentas c ON c.id = mcd.cuenta_id
    WHERE mcd.club_id = v_club_id AND mcd.medio_pago = v_medio;
    v_es_caja := COALESCE(v_es_caja, FALSE);
    IF v_es_caja = FALSE AND v_medio = 'efectivo' THEN
      SELECT c.id, TRUE INTO v_cuenta_id, v_es_caja
      FROM public.cuentas c
      WHERE c.club_id = v_club_id AND c.es_caja_fisica = TRUE AND c.activa = TRUE
      ORDER BY c.orden, c.id LIMIT 1;
    END IF;
  END IF;

  -- Efectivo o cuenta de caja → requiere caja abierta (el dinero entra
  -- al cajón físico del turno actual).
  IF v_es_caja OR v_medio = 'efectivo' THEN
    v_turno_caja_id := public.current_club_caja_abierta();
    IF v_turno_caja_id IS NULL THEN
      RAISE EXCEPTION
        'No hay caja abierta. Pedile a la administración que abra la caja del día antes de cobrar en efectivo.';
    END IF;
  END IF;

  INSERT INTO public.buffet_mesa_cobros (
    club_id, mesa_id, monto, medio_pago, cuenta_id, turno_caja_id,
    jugador_id, usuario_id, observaciones
  ) VALUES (
    v_club_id, p_mesa_id, p_monto, v_medio, v_cuenta_id, v_turno_caja_id,
    p_jugador_id, v_usuario_id,
    NULLIF(TRIM(COALESCE(p_observaciones, '')), '')
  )
  RETURNING * INTO v_cobro;

  RETURN v_cobro;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cobrar_mesa(BIGINT, DECIMAL, VARCHAR, BIGINT, BIGINT, TEXT)
  TO authenticated;
REVOKE ALL ON FUNCTION public.fn_cobrar_mesa(BIGINT, DECIMAL, VARCHAR, BIGINT, BIGINT, TEXT)
  FROM PUBLIC;

-- ============================================================================
-- 4. fn_anular_cobro_mesa — anular un abro erróneo
-- ============================================================================
-- Solo se puede anular mientras la caja que lo registró siga ABIERTA:
-- con la caja cerrada el arqueo ya contó ese efectivo y borrarlo
-- descuadraría el cierre (habría que ajustar a mano).
CREATE OR REPLACE FUNCTION public.fn_anular_cobro_mesa(p_cobro_id BIGINT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := public.current_club_id();
  v_cobro public.buffet_mesa_cobros;
  v_turno_cerrada TIMESTAMPTZ;
BEGIN
  IF v_club_id IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF NOT has_user_permission('mostrador', 'editar') THEN
    RAISE EXCEPTION 'No tenés permiso para anular cobros de mesa.';
  END IF;

  SELECT * INTO v_cobro
  FROM public.buffet_mesa_cobros
  WHERE id = p_cobro_id AND club_id = v_club_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El cobro no existe o no pertenece a tu club.';
  END IF;

  IF v_cobro.turno_caja_id IS NOT NULL THEN
    SELECT cerrada_en INTO v_turno_cerrada
    FROM public.turnos_caja WHERE id = v_cobro.turno_caja_id;
    IF v_turno_cerrada IS NOT NULL THEN
      RAISE EXCEPTION
        'El cobro pertenece a una caja ya cerrada. Pedile a la administración que lo revise con un ajuste.';
    END IF;
  END IF;

  DELETE FROM public.buffet_mesa_cobros WHERE id = v_cobro.id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_anular_cobro_mesa(BIGINT) TO authenticated;
REVOKE ALL ON FUNCTION public.fn_anular_cobro_mesa(BIGINT) FROM PUBLIC;

-- ============================================================================
-- 5. fn_cerrar_venta_mesa — cierre de mesa con abonos previos
-- ============================================================================
-- Crea la venta por el TOTAL de consumos (precio/costo actuales, igual
-- que fn_cerrar_venta) con venta_items completo, pero los venta_pagos
-- solo cubren el SALDO RESTANTE: los abonos ya están en
-- buffet_mesa_cobros con su propio turno/cuenta (cobrados cuando
-- ocurrieron). Requiere saldo 0 tras el cobro del resto → la mesa
-- siempre queda paga para poder cerrar.
CREATE OR REPLACE FUNCTION public.fn_cerrar_venta_mesa(
  p_mesa_id BIGINT,
  p_medio_pago VARCHAR DEFAULT NULL,
  p_cuenta_id BIGINT DEFAULT NULL,
  p_observaciones TEXT DEFAULT NULL,
  p_jugador_id BIGINT DEFAULT NULL,
  p_pagos JSONB DEFAULT NULL
)
RETURNS public.ventas
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := public.current_club_id();
  v_usuario_id UUID := auth.uid();
  v_mesa public.buffet_mesas;
  v_venta public.ventas;
  v_producto public.productos;
  v_total DECIMAL(12,2) := 0;
  v_abonado DECIMAL(12,2);
  v_pendiente DECIMAL(12,2);
  v_pids BIGINT[];
  v_cants INT[];
  v_i INT;
  -- pagos del saldo restante
  v_turno_caja_id BIGINT := NULL;
  v_cuenta_id BIGINT;
  v_es_caja BOOLEAN;
  v_sum_pagos DECIMAL(12,2) := 0;
  v_elem JSONB;
  v_elem_medio VARCHAR(30);
  v_elem_monto DECIMAL(12,2);
  v_elem_cuenta_id BIGINT;
  v_elem_es_caja BOOLEAN;
  v_elem_turno BIGINT;
  v_tiene_efectivo BOOLEAN := FALSE;
  v_medios_distintos INT;
  v_header_medio VARCHAR(30);
  v_header_cuenta BIGINT := NULL;
BEGIN
  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF NOT has_user_permission('mostrador', 'editar') THEN
    RAISE EXCEPTION 'No tenés permiso para cerrar ventas de mesa.';
  END IF;

  -- Lock de la mesa + validación.
  SELECT * INTO v_mesa
  FROM public.buffet_mesas
  WHERE id = p_mesa_id AND club_id = v_club_id AND abierta = TRUE
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La mesa no existe, no pertenece a tu club o ya está cerrada.';
  END IF;

  -- Consolidar consumos (mismo patrón que fn_cerrar_venta).
  SELECT
    array_agg(producto_id ORDER BY producto_id),
    array_agg(cantidad ORDER BY producto_id)
  INTO v_pids, v_cants
  FROM (
    SELECT producto_id, SUM(cantidad)::INT AS cantidad
    FROM public.buffet_mesa_consumos
    WHERE mesa_id = p_mesa_id
    GROUP BY producto_id
  ) c;
  IF v_pids IS NULL THEN
    RAISE EXCEPTION 'La mesa no tiene consumos registrados.';
  END IF;

  -- Lock de productos + total a precios actuales (sin tocar stock:
  -- los consumos ya lo descontaron como 'mesa_consumo').
  PERFORM 1 FROM public.productos
  WHERE id = ANY(v_pids) AND club_id = v_club_id
  ORDER BY id ASC
  FOR UPDATE;

  FOR v_i IN 1..array_length(v_pids, 1) LOOP
    SELECT * INTO v_producto
    FROM public.productos
    WHERE id = v_pids[v_i] AND club_id = v_club_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El producto % ya no existe en tu club.', v_pids[v_i];
    END IF;
    IF NOT v_producto.activo THEN
      RAISE EXCEPTION 'El producto "%" está desactivado, no se puede vender.', v_producto.nombre;
    END IF;
    v_total := v_total + (v_producto.precio * v_cants[v_i]);
  END LOOP;

  v_abonado := public.fn_mesa_total_cobrado(p_mesa_id);
  v_pendiente := v_total - v_abonado;

  IF v_pendiente < -0.01 THEN
    RAISE EXCEPTION
      'La mesa ya tiene $% cobrados, más que el total actual ($%). Revisá los consumos o los cobros.',
      v_abonado, v_total;
  END IF;

  -- ── Pagos del saldo restante ─────────────────────────────────────
  IF p_pagos IS NOT NULL AND jsonb_array_length(p_pagos) > 0 THEN
    IF v_pendiente <= 0.01 THEN
      RAISE EXCEPTION 'La mesa ya está paga: no hace falta registrar más cobros para cerrarla.';
    END IF;
    SELECT COALESCE(SUM((elem->>'monto')::DECIMAL), 0)
    INTO v_sum_pagos
    FROM jsonb_array_elements(p_pagos) elem;
    IF ABS(v_sum_pagos - v_pendiente) > 0.01 THEN
      RAISE EXCEPTION 'La suma de los pagos del saldo ($%) no coincide con lo pendiente ($%).',
        v_sum_pagos, v_pendiente;
    END IF;
    FOR v_elem IN SELECT * FROM jsonb_array_elements(p_pagos) LOOP
      IF (v_elem->>'monto')::DECIMAL <= 0 THEN
        RAISE EXCEPTION 'Cada pago parcial debe ser mayor a 0.';
      END IF;
      IF (v_elem->>'medio_pago') = 'efectivo' THEN
        v_tiene_efectivo := TRUE;
      END IF;
    END LOOP;
    IF v_tiene_efectivo THEN
      v_turno_caja_id := public.current_club_caja_abierta();
      IF v_turno_caja_id IS NULL THEN
        RAISE EXCEPTION
          'No hay caja abierta. Pedile a la administración que abra la caja del día antes de cobrar en efectivo.';
      END IF;
    END IF;
  ELSIF v_pendiente > 0.01 THEN
    -- Pago único del restante (mismo flujo que fn_cerrar_venta).
    IF p_medio_pago IS NULL THEN
      RAISE EXCEPTION 'La mesa tiene $% pendientes: elegí el medio de pago para cerrarla.', v_pendiente;
    END IF;
    IF p_cuenta_id IS NOT NULL THEN
      SELECT c.id, c.es_caja_fisica INTO v_cuenta_id, v_es_caja
      FROM public.cuentas c
      WHERE c.id = p_cuenta_id AND c.club_id = v_club_id;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'La cuenta indicada no existe o no pertenece a tu club.';
      END IF;
    ELSE
      SELECT mcd.cuenta_id, c.es_caja_fisica
        INTO v_cuenta_id, v_es_caja
      FROM public.medio_cuenta_default mcd
      JOIN public.cuentas c ON c.id = mcd.cuenta_id
      WHERE mcd.club_id = v_club_id AND mcd.medio_pago = p_medio_pago;
      v_es_caja := COALESCE(v_es_caja, FALSE);
      IF v_es_caja = FALSE AND p_medio_pago = 'efectivo' THEN
        SELECT c.id, TRUE INTO v_cuenta_id, v_es_caja
        FROM public.cuentas c
        WHERE c.club_id = v_club_id AND c.es_caja_fisica = TRUE AND c.activa = TRUE
        ORDER BY c.orden, c.id LIMIT 1;
      END IF;
    END IF;
    IF v_es_caja OR p_medio_pago = 'efectivo' THEN
      v_turno_caja_id := public.current_club_caja_abierta();
      IF v_turno_caja_id IS NULL THEN
        RAISE EXCEPTION
          'No hay caja abierta. Pedile a la administración que abra la caja del día antes de cobrar en efectivo.';
      END IF;
    END IF;
    v_header_cuenta := v_cuenta_id;
  END IF;

  -- Medio del header: todos los medios involucrados (abonos + restante).
  SELECT COUNT(DISTINCT medio) INTO v_medios_distintos
  FROM (
    SELECT medio_pago AS medio FROM public.buffet_mesa_cobros WHERE mesa_id = p_mesa_id
    UNION
    SELECT elem->>'medio_pago' AS medio
    FROM jsonb_array_elements(COALESCE(p_pagos, '[]'::jsonb)) elem
    UNION
    SELECT p_medio_pago AS medio
    WHERE COALESCE(jsonb_array_length(p_pagos), 0) = 0 AND v_pendiente > 0.01
  ) m
  WHERE medio IS NOT NULL;

  IF v_medios_distintos > 1 THEN
    v_header_medio := 'mixto';
  ELSIF v_medios_distintos = 1 THEN
    SELECT medio INTO v_header_medio
    FROM (
      SELECT medio_pago AS medio FROM public.buffet_mesa_cobros WHERE mesa_id = p_mesa_id
      UNION
      SELECT elem->>'medio_pago' AS medio
      FROM jsonb_array_elements(COALESCE(p_pagos, '[]'::jsonb)) elem
      UNION
      SELECT p_medio_pago AS medio
      WHERE COALESCE(jsonb_array_length(p_pagos), 0) = 0 AND v_pendiente > 0.01
    ) m
    WHERE medio IS NOT NULL
    LIMIT 1;
  ELSE
    v_header_medio := COALESCE(p_medio_pago, 'otro');
  END IF;

  INSERT INTO public.ventas (
    club_id, monto_total, medio_pago, observaciones, usuario_id,
    turno_caja_id, cuenta_id, jugador_id
  ) VALUES (
    v_club_id, v_total, v_header_medio, p_observaciones, v_usuario_id,
    v_turno_caja_id, v_header_cuenta, p_jugador_id
  )
  RETURNING * INTO v_venta;

  -- venta_pagos: SOLO el saldo restante (los abonos ya tienen su fila
  -- en buffet_mesa_cobros con turno/cuenta del momento del cobro).
  IF p_pagos IS NOT NULL AND jsonb_array_length(p_pagos) > 0 THEN
    FOR v_elem IN SELECT * FROM jsonb_array_elements(p_pagos) LOOP
      v_elem_medio := v_elem->>'medio_pago';
      v_elem_monto := (v_elem->>'monto')::DECIMAL(12,2);
      v_elem_cuenta_id := NULL;
      v_elem_es_caja := FALSE;
      v_elem_turno := NULL;

      IF (v_elem->>'cuenta_id') IS NOT NULL THEN
        v_elem_cuenta_id := (v_elem->>'cuenta_id')::BIGINT;
        SELECT es_caja_fisica INTO v_elem_es_caja
        FROM public.cuentas WHERE id = v_elem_cuenta_id AND club_id = v_club_id;
      ELSE
        SELECT mcd.cuenta_id, c.es_caja_fisica
        INTO v_elem_cuenta_id, v_elem_es_caja
        FROM public.medio_cuenta_default mcd
        JOIN public.cuentas c ON c.id = mcd.cuenta_id
        WHERE mcd.club_id = v_club_id AND mcd.medio_pago = v_elem_medio;
        IF v_elem_es_caja = FALSE AND v_elem_medio = 'efectivo' THEN
          SELECT c.id, TRUE INTO v_elem_cuenta_id, v_elem_es_caja
          FROM public.cuentas c
          WHERE c.club_id = v_club_id AND c.es_caja_fisica = TRUE AND c.activa = TRUE
          ORDER BY c.orden, c.id LIMIT 1;
        END IF;
      END IF;

      IF v_elem_es_caja OR v_elem_medio = 'efectivo' THEN
        v_elem_turno := v_turno_caja_id;
      END IF;

      INSERT INTO public.venta_pagos (
        club_id, venta_id, monto, medio_pago, cuenta_id, turno_caja_id, usuario_id, jugador_id
      ) VALUES (
        v_club_id, v_venta.id, v_elem_monto, v_elem_medio, v_elem_cuenta_id,
        v_elem_turno, v_usuario_id,
        COALESCE((v_elem->>'jugador_id')::BIGINT, p_jugador_id)
      );
    END LOOP;
  ELSIF v_pendiente > 0.01 THEN
    INSERT INTO public.venta_pagos (
      club_id, venta_id, monto, medio_pago, cuenta_id, turno_caja_id, usuario_id, jugador_id
    ) VALUES (
      v_club_id, v_venta.id, v_pendiente, p_medio_pago, v_cuenta_id,
      v_turno_caja_id, v_usuario_id, p_jugador_id
    );
  END IF;

  -- Items de la venta (snapshot precio/costo actuales). SIN movimientos
  -- de stock: ya salieron como 'mesa_consumo' al cargarse.
  FOR v_i IN 1..array_length(v_pids, 1) LOOP
    SELECT * INTO v_producto FROM public.productos WHERE id = v_pids[v_i];
    INSERT INTO public.venta_items (
      club_id, venta_id, producto_id, producto_nombre,
      cantidad, precio_unitario, costo_unitario, subtotal,
      linea
    ) VALUES (
      v_club_id, v_venta.id, v_producto.id, v_producto.nombre,
      v_cants[v_i], v_producto.precio, v_producto.costo,
      v_producto.precio * v_cants[v_i],
      v_producto.linea
    );
  END LOOP;

  -- Backfill venta_id en los abonos + cierre de la mesa.
  UPDATE public.buffet_mesa_cobros SET venta_id = v_venta.id WHERE mesa_id = p_mesa_id;
  UPDATE public.buffet_mesas
  SET abierta = FALSE,
      cerrada_at = NOW(),
      venta_id = v_venta.id
  WHERE id = p_mesa_id;

  RETURN v_venta;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cerrar_venta_mesa(BIGINT, VARCHAR, BIGINT, TEXT, BIGINT, JSONB)
  TO authenticated;
REVOKE ALL ON FUNCTION public.fn_cerrar_venta_mesa(BIGINT, VARCHAR, BIGINT, TEXT, BIGINT, JSONB)
  FROM PUBLIC;

-- ============================================================================
-- 6. fn_quitar_consumo_mesa — guard contra bajar de lo ya cobrado
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_quitar_consumo_mesa(
  p_mesa_id BIGINT,
  p_producto_id BIGINT,
  p_cantidad INT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT := public.current_club_id();
  v_usuario_id UUID := auth.uid();
  v_mesa public.buffet_mesas;
  v_existente public.buffet_mesa_consumos;
  v_a_reponer INT;
  v_precio DECIMAL(12,2);
  v_total_despues DECIMAL(12,2);
  v_cobrado DECIMAL(12,2);
BEGIN
  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF NOT has_user_permission('mostrador', 'editar') THEN
    RAISE EXCEPTION 'No tenés permiso para quitar consumos.';
  END IF;
  IF p_cantidad IS NULL OR p_cantidad <= 0 THEN
    RAISE EXCEPTION 'La cantidad debe ser mayor a 0.';
  END IF;

  SELECT * INTO v_mesa
  FROM public.buffet_mesas
  WHERE id = p_mesa_id AND club_id = v_club_id AND abierta = TRUE
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La mesa no existe, no pertenece a tu club o ya está cerrada.';
  END IF;

  SELECT * INTO v_existente
  FROM public.buffet_mesa_consumos
  WHERE mesa_id = p_mesa_id AND producto_id = p_producto_id
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Ese producto no está cargado en la mesa.';
  END IF;

  -- 0188: no dejar el total por debajo de lo ya cobrado (abonos).
  SELECT p.precio INTO v_precio
  FROM public.productos p WHERE p.id = p_producto_id;
  v_a_reponer := LEAST(p_cantidad, v_existente.cantidad);
  v_total_despues := public.fn_mesa_total_consumos(p_mesa_id)
                     - (v_precio * v_a_reponer);
  v_cobrado := public.fn_mesa_total_cobrado(p_mesa_id);
  IF v_cobrado > v_total_despues + 0.01 THEN
    RAISE EXCEPTION
      'La mesa ya tiene $% cobrados. No se puede quitar consumos por debajo de lo abonado — anulá el cobro primero.',
      v_cobrado;
  END IF;

  IF p_cantidad >= v_existente.cantidad THEN
    DELETE FROM public.buffet_mesa_consumos WHERE id = v_existente.id;
  ELSE
    UPDATE public.buffet_mesa_consumos
    SET cantidad = cantidad - p_cantidad
    WHERE id = v_existente.id;
  END IF;

  INSERT INTO public.movimientos_stock (
    club_id, producto_id, cantidad, fuente,
    observaciones, usuario_id
  ) VALUES (
    v_club_id, p_producto_id, v_a_reponer, 'reposicion_mesa_consumo',
    'Quitado de mesa ' || COALESCE(v_mesa.nombre, '#' || p_mesa_id::TEXT),
    v_usuario_id
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_quitar_consumo_mesa(BIGINT, BIGINT, INT)
  TO authenticated;
REVOKE ALL ON FUNCTION public.fn_quitar_consumo_mesa(BIGINT, BIGINT, INT)
  FROM PUBLIC;

-- ============================================================================
-- 7. fn_cerrar_caja — mesa_cobros suman al esperado del cajón
--    (cuerpo idéntico a 0187 + la rama nueva)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_cerrar_caja(
  p_turno_caja_id BIGINT,
  p_efectivo_contado DECIMAL,
  p_observaciones TEXT DEFAULT NULL,
  p_diferencia_accion VARCHAR DEFAULT NULL,
  p_diferencia_cuenta_id BIGINT DEFAULT NULL,
  p_diferencia_motivo TEXT DEFAULT NULL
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
  v_uni_id BIGINT;
  v_uni_nombre VARCHAR(80);
  v_accion VARCHAR;
  v_motivo TEXT;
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

  IF ABS(v_diferencia) > 0.01 THEN
    v_motivo := NULLIF(TRIM(COALESCE(p_diferencia_motivo, '')), '');
    IF v_motivo IS NULL THEN
      RAISE EXCEPTION
        'La caja tiene una diferencia de % — indicá el motivo para poder cerrar.',
        TO_CHAR(v_diferencia, 'FM999G999G999D99');
    END IF;

    SELECT c.id INTO v_cuenta_caja
    FROM public.cuentas c
    WHERE c.club_id = v_club_id
      AND c.es_caja_fisica = TRUE
      AND c.activa = TRUE
    ORDER BY c.orden, c.id
    LIMIT 1;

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

  UPDATE public.turnos_caja
  SET cerrada_en = NOW(),
      usuario_cierre = auth.uid(),
      efectivo_esperado = v_esperado,
      efectivo_contado = p_efectivo_contado,
      diferencia = v_diferencia,
      observaciones_cierre = p_observaciones
  WHERE id = p_turno_caja_id
  RETURNING * INTO v_turno;

  RETURN v_turno;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_cerrar_caja(BIGINT, DECIMAL, TEXT, VARCHAR, BIGINT, TEXT)
  TO authenticated;

-- ============================================================================
-- 8. v_movimientos_cuenta — saldo de cuentas incluye abonos de mesa
-- ============================================================================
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
  SELECT vp.cuenta_id, vp.club_id, vp.fecha_hora, 'venta_pago', vp.id, 1::smallint, vp.monto
  FROM public.venta_pagos vp
  JOIN public.ventas v ON v.id = vp.venta_id AND v.club_id = vp.club_id AND v.activa = TRUE
  WHERE vp.cuenta_id IS NOT NULL
  UNION ALL
  -- 0188: abonos de mesas buffet (cobros parciales sobre mesa abierta)
  SELECT mc.cuenta_id, mc.club_id, mc.fecha_hora, 'mesa_cobro', mc.id, 1::smallint, mc.monto
  FROM public.buffet_mesa_cobros mc WHERE mc.cuenta_id IS NOT NULL
  UNION ALL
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
  SELECT COALESCE(cm.cuenta_id, mcd.cuenta_id), cm.club_id, cm.fecha_hora,
         'caja_manual', cm.id,
         (CASE WHEN cm.tipo = 'ajuste_positivo' THEN 1 ELSE -1 END)::smallint, cm.monto
  FROM public.caja_movimientos_manuales cm
  LEFT JOIN public.medio_cuenta_default mcd
    ON mcd.club_id = cm.club_id AND mcd.medio_pago = 'efectivo'
  WHERE cm.impacta_cuenta = TRUE
    AND COALESCE(cm.cuenta_id, mcd.cuenta_id) IS NOT NULL
  UNION ALL
  SELECT tr.cuenta_origen_id, tr.club_id, tr.fecha::timestamptz, 'transferencia_origen', tr.id, (-1)::smallint, tr.monto
  FROM public.transferencias tr
  UNION ALL
  SELECT tr.cuenta_destino_id, tr.club_id, tr.fecha::timestamptz, 'transferencia_destino', tr.id, 1::smallint, tr.monto
  FROM public.transferencias tr;

COMMENT ON VIEW public.v_movimientos_cuenta IS
  'Libro mayor derivado de tesorería. 0188: + abonos de mesas buffet
   (buffet_mesa_cobros) — el cobro parcial impacta la cuenta en el
   momento, igual que reserva_pagos/clase_cobros/venta_pagos.';

-- ============================================================================
-- 9. v_movimientos_cuenta_detalle_sin_reversion — auditoría de abonos
-- ============================================================================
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

  -- 3b. 0188: abonos de mesas buffet (cobro parcial sobre mesa abierta)
  SELECT
    ('mesa_cobro_' || mc.id)::text AS id,
    mc.club_id,
    mc.cuenta_id,
    c.nombre AS cuenta_nombre,
    c.tipo AS tipo_cuenta,
    mc.fecha_hora AS fecha_hora,
    'mesa_cobro'::text AS origen,
    'Abono Mesa'::text AS concepto,
    COALESCE(
      NULLIF(TRIM(COALESCE(mc.observaciones, '')), ''),
      'Abono ' || COALESCE(bm.nombre, 'mesa #' || mc.mesa_id::text) || ' (' || mc.medio_pago || ')'
    )::text AS detalle,
    1::smallint AS signo,
    mc.monto::numeric(12,2) AS monto,
    mc.usuario_id,
    COALESCE(u.nombre, 'Sistema')::text AS usuario_nombre,
    u.rol AS usuario_rol,
    mc.turno_caja_id
  FROM buffet_mesa_cobros mc
  JOIN cuentas c ON c.id = mc.cuenta_id
  LEFT JOIN buffet_mesas bm ON bm.id = mc.mesa_id
  LEFT JOIN usuarios u ON u.id = mc.usuario_id
  WHERE mc.cuenta_id IS NOT NULL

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

  -- 7. Movimientos manuales de caja
  SELECT
    ('caja_manual_' || cm.id)::text AS id,
    cm.club_id,
    COALESCE(cm.cuenta_id, mcd.cuenta_id) AS cuenta_id,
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
  LEFT JOIN medio_cuenta_default mcd
    ON mcd.club_id = cm.club_id AND mcd.medio_pago = 'efectivo'
  LEFT JOIN cuentas c ON c.id = COALESCE(cm.cuenta_id, mcd.cuenta_id)
  LEFT JOIN usuarios u ON u.id = cm.usuario_id
  WHERE cm.impacta_cuenta = TRUE
    AND COALESCE(cm.cuenta_id, mcd.cuenta_id) IS NOT NULL;

COMMENT ON VIEW public.v_movimientos_cuenta_detalle_sin_reversion IS
  'Detalle del libro mayor sin reversiones de venta. 0188: + rama
   mesa_cobro (abonos de mesas buffet sobre mesa abierta).';

-- ============================================================================
-- 10. fn_transferencias_dia — abonos a cuentas no-efectivo visibles
-- ============================================================================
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

  -- 0188: abonos de mesas a cuentas no-efectivo (MP, banco, billetera)
  SELECT
    'mesa:' || mc.id::text,
    mc.fecha_hora,
    'mesa'::text,
    'Abono mesa ' || COALESCE(bm.nombre, '#' || mc.mesa_id::text),
    mc.observaciones,
    mc.monto::numeric,
    mc.cuenta_id
  FROM buffet_mesa_cobros mc
  CROSS JOIN bounds b
  LEFT JOIN cuentas c ON c.id = mc.cuenta_id
  LEFT JOIN buffet_mesas bm ON bm.id = mc.mesa_id
  WHERE (c.es_caja_fisica = FALSE OR mc.medio_pago = 'transferencia')
    AND mc.fecha_hora >= b.desde_ts
    AND mc.fecha_hora <  b.hasta_ts

  UNION ALL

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

  ORDER BY fecha_hora DESC;
$$;

GRANT EXECUTE ON FUNCTION fn_transferencias_dia(DATE, DATE) TO authenticated;

COMMIT;

-- ============================================================================
-- FIN 0188_abonos_mesas_buffet.sql
-- ============================================================================
--
-- VERIFICACIÓN POST-MIGRACIÓN:
-- 1. Abrir mesa → cargar consumo → "Cobrar" un abono parcial → el
--    arqueo de la caja abierta lo suma en el momento (esperado sube).
-- 2. La mesa muestra abonado/pendiente; no se puede cerrar hasta pagar
--    el saldo; al cerrar, venta_pagos solo tiene el restante.
-- 3. Quitar un consumo que deje el total por debajo de lo cobrado →
--    error pidiendo anular el cobro primero.
-- 4. Abono en efectivo sin caja abierta → error; con caja → entra al
--    turno actual aunque la mesa se cierre otro día.
-- 5. Anular un abono con su caja abierta → desaparece del libro y del
--    esperado; con caja cerrada → error.
