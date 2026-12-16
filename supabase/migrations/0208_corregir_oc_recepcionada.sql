-- ============================================================================
-- 0208 — Corrección de una OC ya recepcionada
-- ----------------------------------------------------------------------------
-- Hasta acá una OC en estado='recibida' era inmutable: si se cargó el
-- producto/quantity/costo equivocado había que anular pagos, tocar stock a
-- mano y recrear todo. Esta migración agrega fn_corregir_oc_recepcionada:
-- reemplaza el set de ítems de la recepción y propaga el impacto:
--
--   * compra_items      → se borran y se reinsertan con los datos corregidos.
--   * movimientos_stock → se borran los de la OC y se insertan los nuevos
--                         (mismo fuente 'compra_manual'; el delta de stock
--                         queda implícito: stock_final = stock_actual
--                         − qty_vieja + qty_nueva por producto).
--   * productos.costo   → se recalcula por producto afectado con la
--                         identidad valor_stock = stock × costo:
--                           costo_nuevo =
--                             (stock×costo − qty_vieja×ppp_viejo
--                              + qty_nueva×ppp_nuevo) / stock_nuevo
--                         (mismo promedio ponderado que fn_recibir_oc,
--                         "des-contaminado" del aporte viejo).
--   * compras           → monto_neto / monto_iva / monto_total corregidos.
--   * gastos + cuotas   → gastos.monto se recalcula (neto RI / total mono,
--                         igual que en recepción) y las cuotas NO PAGADAS
--                         se redistribuyen: el anticipo conserva su monto
--                         y las cuotas regulares reparten
--                         (total_nuevo − anticipo) en partes iguales
--                         (última absorbe residuo — idéntico a 0063).
--   * Auditoría         → tabla compra_correcciones (append-only) con el
--                         snapshot de ítems y totales antes/después.
--
-- GUARDAS:
--   * Solo admin (mismo gate que fn_recibir_oc: mueve stock + deuda).
--   * La OC tiene que estar 'recibida'.
--   * Ninguna cuota del gasto puede estar pagada → si hay pagos, primero
--     se anulan desde Cuentas por Pagar (fn_anular_pago_cuota) y después
--     se corrige. Esto evita descuadrar caja/cuentas.
--   * El stock resultante por producto no puede quedar negativo.
--   * El anticipo (si existe) no puede ser >= al nuevo total.
--
-- NO toca: comprobante, condición de pago, proveedor, fecha_recepcion,
-- estado (sigue 'recibida'), ni las cuotas ya pagadas (no puede haber).
-- ============================================================================

BEGIN;


-- ============================================================================
-- 1. Tabla de auditoría compra_correcciones (append-only)
-- ============================================================================
CREATE TABLE compra_correcciones (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES clubes(id),
  compra_id BIGINT NOT NULL REFERENCES compras(id) ON DELETE RESTRICT,
  gasto_id BIGINT REFERENCES gastos(id) ON DELETE RESTRICT,

  -- Snapshot completo antes/después (ítems con todos los campos de
  -- compra_items + totales de cabecera). JSONB para no acoplar el schema.
  items_anteriores JSONB NOT NULL,
  items_nuevos     JSONB NOT NULL,
  totales_anteriores JSONB NOT NULL,   -- {neto, iva, total, monto_gasto}
  totales_nuevos     JSONB NOT NULL,

  motivo TEXT,
  usuario_id UUID NOT NULL REFERENCES usuarios(id),
  fecha_hora TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_compra_correcciones_compra
  ON compra_correcciones (compra_id, fecha_hora DESC);

COMMENT ON TABLE compra_correcciones IS
  'Libro append-only de correcciones de OCs ya recepcionadas (0208).
   Una fila por corrección: snapshot de ítems y totales antes/después +
   motivo + usuario. Inmutable (sin UPDATE/DELETE).';

ALTER TABLE compra_correcciones ENABLE ROW LEVEL SECURITY;

CREATE POLICY "compra_correcciones_select_propio_club"
ON compra_correcciones FOR SELECT TO authenticated
USING (club_id = current_club_id());

CREATE POLICY "compra_correcciones_insert_admin"
ON compra_correcciones FOR INSERT TO authenticated
WITH CHECK (
  club_id = current_club_id()
  AND current_user_rol() = 'admin'
);

GRANT SELECT, INSERT ON compra_correcciones TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE compra_correcciones_id_seq TO authenticated;


-- ============================================================================
-- 2. fn_corregir_oc_recepcionada
-- ============================================================================
CREATE OR REPLACE FUNCTION fn_corregir_oc_recepcionada(
  p_compra_id BIGINT,
  p_items_recepcion JSONB,
  p_motivo TEXT DEFAULT NULL
)
RETURNS compras
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_compra compras;
  v_condicion_fiscal VARCHAR;
  v_gasto gastos;
  -- arrays del set NUEVO (mismo orden que fn_recibir_oc: ASC por producto)
  v_pids BIGINT[];
  v_bultos INT[];
  v_und_por_bulto INT[];
  v_costos_por_bulto DECIMAL(12,2)[];
  v_tasas_iva DECIMAL(5,2)[];
  v_nuevos_costos DECIMAL(12,2)[];
  v_i INT;
  v_n INT;
  -- por item del loop
  v_producto productos;
  v_cant INT;
  v_costo_unit_neto DECIMAL(12,2);
  v_subtotal_neto DECIMAL(12,2);
  v_subtotal_iva DECIMAL(12,2);
  v_subtotal_total DECIMAL(12,2);
  v_costo_unit_ppp DECIMAL(12,2);
  -- acumuladores
  v_monto_neto DECIMAL(12,2) := 0;
  v_monto_iva DECIMAL(12,2) := 0;
  v_monto_total DECIMAL(12,2) := 0;
  v_monto_gasto DECIMAL(12,2);
  v_obs_gasto TEXT;
  -- items anteriores (para stock/costo/auditoría)
  v_items_antes JSONB;
  v_qty_vieja INT;
  v_ppp_viejo DECIMAL(12,2);
  v_stock_ahora INT;
  v_stock_nuevo INT;
  v_costo_ahora DECIMAL(12,2);
  v_costo_nuevo DECIMAL(12,2);
  v_valor_ajuste DECIMAL(14,2);
  -- cuotas
  v_anticipo_monto DECIMAL(12,2) := 0;
  v_cuotas_regulares INT := 0;
  v_resto DECIMAL(12,2);
  v_cuota_base DECIMAL(12,2);
  v_cuota_actual DECIMAL(12,2);
  v_idx INT := 0;
  v_monto_gasto_antes DECIMAL(12,2);
  v_gc RECORD;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF current_user_rol() <> 'admin' THEN
    RAISE EXCEPTION 'Solo el administrador puede corregir una orden de compra recepcionada.';
  END IF;

  -- ── OC: existe, es del club, está recibida, tiene gasto ────────────
  SELECT * INTO v_compra
  FROM compras
  WHERE id = p_compra_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La OC no existe o no pertenece a tu club.';
  END IF;
  IF v_compra.estado <> 'recibida' THEN
    RAISE EXCEPTION 'Solo se pueden corregir OCs en estado "recibida". Esta OC está %.', v_compra.estado;
  END IF;
  IF v_compra.gasto_id IS NULL THEN
    RAISE EXCEPTION 'Esta OC recibida no tiene gasto vinculado; no se puede corregir automáticamente.';
  END IF;

  -- ── Items nuevos: mismo contrato que fn_recibir_oc ─────────────────
  IF p_items_recepcion IS NULL OR jsonb_array_length(p_items_recepcion) = 0 THEN
    RAISE EXCEPTION 'La corrección tiene que tener al menos un ítem. Si la recepción fue un error total, anulá los pagos y gestioná la devolución con el proveedor.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_items_recepcion) x
    GROUP BY (x->>'producto_id')::BIGINT HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Hay productos duplicados en la corrección. Consolidá cada producto en una sola línea.';
  END IF;

  SELECT
    array_agg((x->>'producto_id')::BIGINT ORDER BY (x->>'producto_id')::BIGINT),
    array_agg((x->>'cantidad_bultos')::INT ORDER BY (x->>'producto_id')::BIGINT),
    array_agg((x->>'unidades_por_bulto')::INT ORDER BY (x->>'producto_id')::BIGINT),
    array_agg((x->>'costo_por_bulto')::DECIMAL(12,2) ORDER BY (x->>'producto_id')::BIGINT),
    array_agg((x->>'tasa_iva')::DECIMAL(5,2) ORDER BY (x->>'producto_id')::BIGINT)
  INTO v_pids, v_bultos, v_und_por_bulto, v_costos_por_bulto, v_tasas_iva
  FROM jsonb_array_elements(p_items_recepcion) x;

  v_n := array_length(v_pids, 1);

  FOR v_i IN 1..v_n LOOP
    IF v_bultos[v_i] IS NULL OR v_bultos[v_i] <= 0 THEN
      RAISE EXCEPTION 'La cantidad de bultos debe ser mayor a 0 (ítem %).', v_i;
    END IF;
    IF v_und_por_bulto[v_i] IS NULL OR v_und_por_bulto[v_i] <= 0 THEN
      RAISE EXCEPTION 'Las unidades por bulto deben ser mayor a 0 (ítem %).', v_i;
    END IF;
    IF v_costos_por_bulto[v_i] IS NULL OR v_costos_por_bulto[v_i] < 0 THEN
      RAISE EXCEPTION 'El costo por bulto debe ser >= 0 (ítem %).', v_i;
    END IF;
    IF v_tasas_iva[v_i] IS NULL OR v_tasas_iva[v_i] < 0 OR v_tasas_iva[v_i] > 100 THEN
      RAISE EXCEPTION 'La tasa de IVA debe estar entre 0 y 100 (ítem %).', v_i;
    END IF;
  END LOOP;

  -- ── Snapshot de ítems anteriores + agregarlos al set de locks ───────
  SELECT COALESCE(jsonb_agg(to_jsonb(ci.*) ORDER BY ci.id), '[]'::jsonb)
  INTO v_items_antes
  FROM compra_items ci
  WHERE ci.compra_id = p_compra_id;

  -- Lock de productos: unión de los del set nuevo y los que tenían la OC.
  PERFORM 1 FROM productos p
  WHERE p.club_id = v_club_id
    AND (p.id = ANY(v_pids)
         OR p.id IN (SELECT (e->>'producto_id')::BIGINT
                     FROM jsonb_array_elements(v_items_antes) e))
  ORDER BY p.id ASC
  FOR UPDATE;

  -- ── Validar productos nuevos + calcular totales y PPP nuevo ────────
  v_nuevos_costos := ARRAY[]::DECIMAL(12,2)[];
  FOR v_i IN 1..v_n LOOP
    SELECT * INTO v_producto
    FROM productos WHERE id = v_pids[v_i] AND club_id = v_club_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El producto % no existe o no pertenece a tu club.', v_pids[v_i];
    END IF;
    IF NOT v_producto.activo THEN
      RAISE EXCEPTION 'El producto "%" está desactivado, no se puede usar en la corrección.', v_producto.nombre;
    END IF;
    IF v_producto.linea <> v_compra.linea THEN
      RAISE EXCEPTION
        'El producto "%" es de la línea %, no coincide con la línea de la OC (%).',
        v_producto.nombre, v_producto.linea, v_compra.linea;
    END IF;

    v_cant := v_bultos[v_i] * v_und_por_bulto[v_i];
    v_costo_unit_neto := ROUND(v_costos_por_bulto[v_i] / v_und_por_bulto[v_i]::DECIMAL, 2);
    v_subtotal_neto := v_bultos[v_i]::DECIMAL * v_costos_por_bulto[v_i];
    v_subtotal_iva := ROUND(v_subtotal_neto * v_tasas_iva[v_i] / 100, 2);
    v_subtotal_total := v_subtotal_neto + v_subtotal_iva;

    IF v_compra.condicion_fiscal_club = 'responsable_inscripto' THEN
      v_costo_unit_ppp := v_costo_unit_neto;
    ELSE
      v_costo_unit_ppp := ROUND(
        (v_costos_por_bulto[v_i] * (1 + v_tasas_iva[v_i] / 100))
        / v_und_por_bulto[v_i]::DECIMAL,
      2);
    END IF;

    v_nuevos_costos := v_nuevos_costos || v_costo_unit_ppp;
    v_monto_neto := v_monto_neto + v_subtotal_neto;
    v_monto_iva := v_monto_iva + v_subtotal_iva;
    v_monto_total := v_monto_total + v_subtotal_total;
  END LOOP;

  IF v_compra.condicion_fiscal_club = 'responsable_inscripto' THEN
    v_monto_gasto := v_monto_neto;
  ELSE
    v_monto_gasto := v_monto_total;
  END IF;

  -- ── Guardas sobre el gasto/cuotas ANTES de tocar nada ──────────────
  SELECT * INTO v_gasto FROM gastos
  WHERE id = v_compra.gasto_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El gasto vinculado a la OC no existe.';
  END IF;

  -- Lock de las cuotas (consistencia de la guarda "sin pagos" frente a un
  -- fn_pagar_cuota concurrente — mismo patrón que fn_anular_gasto, 0048).
  PERFORM 1 FROM gasto_cuotas
  WHERE gasto_id = v_gasto.id AND club_id = v_club_id
  FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM gasto_cuotas gc
    WHERE gc.gasto_id = v_gasto.id AND gc.fecha_pago IS NOT NULL
  ) THEN
    RAISE EXCEPTION
      'La OC tiene cuotas ya pagadas. Anulá primero los pagos desde Cuentas por Pagar y después corregí la OC.';
  END IF;

  -- Anticipo comprometido (cuota es_anticipo) y cantidad de cuotas
  -- regulares — la estructura del plan NO cambia, solo los montos.
  SELECT COALESCE(SUM(gc.monto) FILTER (WHERE gc.es_anticipo), 0),
         COUNT(*) FILTER (WHERE NOT gc.es_anticipo)
  INTO v_anticipo_monto, v_cuotas_regulares
  FROM gasto_cuotas gc
  WHERE gc.gasto_id = v_gasto.id AND gc.club_id = v_club_id;

  IF v_anticipo_monto >= v_monto_total THEN
    RAISE EXCEPTION
      'El anticipo registrado ($%) no puede ser igual ni mayor al nuevo total con IVA ($%). Ajustá el plan de cuotas desde Cuentas por Pagar antes de corregir.',
      v_anticipo_monto, v_monto_total;
  END IF;

  IF v_cuotas_regulares = 0 AND v_monto_total - v_anticipo_monto <> 0 THEN
    RAISE EXCEPTION 'El plan de cuotas de esta OC no tiene cuotas regulares; no se puede redistribuir el nuevo total.';
  END IF;

  -- ── Recalcular stock y costo PPP por producto afectado ─────────────
  -- Productos del set NUEVO.
  FOR v_i IN 1..v_n LOOP
    SELECT * INTO v_producto FROM productos WHERE id = v_pids[v_i];

    -- ¿Cuánto de este producto tenía la recepción vieja?
    SELECT COALESCE(SUM((e->>'cantidad')::INT), 0),
           COALESCE(AVG((e->>'costo_unitario_ppp')::DECIMAL(12,2)), 0)
    INTO v_qty_vieja, v_ppp_viejo
    FROM jsonb_array_elements(v_items_antes) e
    WHERE (e->>'producto_id')::BIGINT = v_producto.id;

    -- stock actual (incluye la recepción vieja todavía)
    SELECT COALESCE(SUM(cantidad), 0)::INT INTO v_stock_ahora
    FROM movimientos_stock WHERE producto_id = v_producto.id;

    v_cant := v_bultos[v_i] * v_und_por_bulto[v_i];
    v_stock_nuevo := v_stock_ahora - v_qty_vieja + v_cant;

    IF v_stock_nuevo < 0 THEN
      RAISE EXCEPTION
        'Corregir "%" dejaría el stock en negativo (% unidades). Ajustá el stock manualmente o revisá la cantidad.',
        v_producto.nombre, v_stock_nuevo;
    END IF;

    v_costo_ahora := v_producto.costo;

    IF v_stock_nuevo <= 0 OR v_costo_ahora IS NULL THEN
      -- Sin stock o sin costo previo: el PPP queda como el de esta compra.
      v_costo_nuevo := CASE WHEN v_cant > 0 THEN v_nuevos_costos[v_i] ELSE v_costo_ahora END;
    ELSE
      -- valor del pool menos el aporte viejo, más el nuevo.
      v_valor_ajuste :=
        v_stock_ahora::DECIMAL * v_costo_ahora
        - v_qty_vieja::DECIMAL * v_ppp_viejo
        + v_cant::DECIMAL * v_nuevos_costos[v_i];
      v_costo_nuevo := ROUND(v_valor_ajuste / v_stock_nuevo::DECIMAL, 2);
      IF v_costo_nuevo < 0 THEN v_costo_nuevo := 0; END IF;
    END IF;

    UPDATE productos SET costo = v_costo_nuevo WHERE id = v_producto.id;
  END LOOP;

  -- Productos que estaban en la recepción vieja y NO están en la nueva:
  -- su aporte sale del pool (qty nueva = 0).
  FOR v_i IN 1..COALESCE(jsonb_array_length(v_items_antes), 0) LOOP
    DECLARE
      v_pid BIGINT := (v_items_antes->(v_i-1)->>'producto_id')::BIGINT;
      v_en_nuevo BOOLEAN;
      v_prod productos;
      v_qty_v INT;
      v_ppp_v DECIMAL(12,2);
      v_stock_a INT;
      v_stock_n INT;
      v_costo_a DECIMAL(12,2);
      v_costo_n DECIMAL(12,2);
    BEGIN
      SELECT EXISTS (
        SELECT 1 FROM jsonb_array_elements(p_items_recepcion) x
        WHERE (x->>'producto_id')::BIGINT = v_pid
      ) INTO v_en_nuevo;
      IF v_en_nuevo THEN CONTINUE; END IF;

      SELECT * INTO v_prod FROM productos WHERE id = v_pid;
      IF NOT FOUND THEN CONTINUE; END IF;

      SELECT COALESCE(SUM((e->>'cantidad')::INT), 0),
             COALESCE(AVG((e->>'costo_unitario_ppp')::DECIMAL(12,2)), 0)
      INTO v_qty_v, v_ppp_v
      FROM jsonb_array_elements(v_items_antes) e
      WHERE (e->>'producto_id')::BIGINT = v_pid;

      SELECT COALESCE(SUM(cantidad), 0)::INT INTO v_stock_a
      FROM movimientos_stock WHERE producto_id = v_pid;

      v_stock_n := v_stock_a - v_qty_v;
      IF v_stock_n < 0 THEN
        RAISE EXCEPTION
          'Quitar "%" de la OC dejaría el stock en negativo (% unidades). Ajustá el stock manualmente primero.',
          v_prod.nombre, v_stock_n;
      END IF;

      v_costo_a := v_prod.costo;
      IF v_stock_n <= 0 OR v_costo_a IS NULL THEN
        v_costo_n := v_costo_a;  -- sin stock el costo no cambia
      ELSE
        v_costo_n := ROUND(
          (v_stock_a::DECIMAL * v_costo_a - v_qty_v::DECIMAL * v_ppp_v)
          / v_stock_n::DECIMAL,
        2);
        IF v_costo_n < 0 THEN v_costo_n := 0; END IF;
      END IF;

      UPDATE productos SET costo = v_costo_n WHERE id = v_pid;
    END;
  END LOOP;

  -- ── Reescribir movimientos de stock + compra_items ──────────────────
  DELETE FROM movimientos_stock WHERE compra_id = p_compra_id;
  DELETE FROM compra_items WHERE compra_id = p_compra_id;

  FOR v_i IN 1..v_n LOOP
    SELECT * INTO v_producto FROM productos WHERE id = v_pids[v_i];
    v_cant := v_bultos[v_i] * v_und_por_bulto[v_i];
    v_costo_unit_neto := ROUND(v_costos_por_bulto[v_i] / v_und_por_bulto[v_i]::DECIMAL, 2);
    v_subtotal_neto := v_bultos[v_i]::DECIMAL * v_costos_por_bulto[v_i];
    v_subtotal_iva := ROUND(v_subtotal_neto * v_tasas_iva[v_i] / 100, 2);
    v_subtotal_total := v_subtotal_neto + v_subtotal_iva;

    IF v_compra.condicion_fiscal_club = 'responsable_inscripto' THEN
      v_costo_unit_ppp := v_costo_unit_neto;
    ELSE
      v_costo_unit_ppp := ROUND(
        (v_costos_por_bulto[v_i] * (1 + v_tasas_iva[v_i] / 100))
        / v_und_por_bulto[v_i]::DECIMAL,
      2);
    END IF;

    INSERT INTO compra_items (
      club_id, compra_id, producto_id, producto_nombre,
      cantidad, costo_unitario_compra, subtotal, linea,
      cantidad_bultos, unidades_por_bulto, costo_por_bulto,
      tasa_iva, subtotal_iva, subtotal_total, costo_unitario_ppp
    ) VALUES (
      v_club_id, p_compra_id, v_producto.id, v_producto.nombre,
      v_cant, v_costo_unit_neto, v_subtotal_neto, v_producto.linea,
      v_bultos[v_i], v_und_por_bulto[v_i], v_costos_por_bulto[v_i],
      v_tasas_iva[v_i], v_subtotal_iva, v_subtotal_total, v_costo_unit_ppp
    );

    INSERT INTO movimientos_stock (
      club_id, producto_id, cantidad, fuente,
      venta_id, reserva_consumo_id, compra_id,
      observaciones, usuario_id
    ) VALUES (
      v_club_id, v_producto.id, v_cant, 'compra_manual',
      NULL, NULL, p_compra_id,
      'Recepción corregida de OC #' || p_compra_id::TEXT,
      v_usuario_id
    );
  END LOOP;

  -- ── Redistribuir cuotas no pagadas ─────────────────────────────────
  -- Anticipo conserva su monto; las regulares reparten el resto en
  -- partes iguales (la última absorbe el residuo — idéntico a 0063).
  v_resto := v_monto_total - v_anticipo_monto;
  IF v_cuotas_regulares > 0 THEN
    v_cuota_base := ROUND(v_resto / v_cuotas_regulares::DECIMAL, 2);
    v_idx := 0;
    FOR v_gc IN
      SELECT id
      FROM gasto_cuotas
      WHERE gasto_id = v_gasto.id AND club_id = v_club_id
        AND NOT es_anticipo
      ORDER BY numero
    LOOP
      v_idx := v_idx + 1;
      IF v_idx = v_cuotas_regulares THEN
        v_cuota_actual := v_resto - v_cuota_base * (v_cuotas_regulares - 1);
      ELSE
        v_cuota_actual := v_cuota_base;
      END IF;
      UPDATE gasto_cuotas SET monto = v_cuota_actual WHERE id = v_gc.id;
    END LOOP;
  END IF;

  -- ── Actualizar gasto madre + observación de corrección ─────────────
  v_monto_gasto_antes := v_gasto.monto;
  v_obs_gasto := COALESCE(v_gasto.observaciones, '');
  IF p_motivo IS NOT NULL AND TRIM(p_motivo) <> '' THEN
    v_obs_gasto := TRIM(v_obs_gasto || ' — OC corregida: ' || TRIM(p_motivo));
  END IF;
  v_obs_gasto := NULLIF(v_obs_gasto, '');

  UPDATE gastos
  SET monto = v_monto_gasto,
      observaciones = v_obs_gasto
  WHERE id = v_gasto.id
  RETURNING * INTO v_gasto;

  -- ── Actualizar cabecera de la compra ────────────────────────────────
  UPDATE compras
  SET monto_neto = v_monto_neto,
      monto_iva = v_monto_iva,
      monto_total = v_monto_total
  WHERE id = p_compra_id;

  -- ── Auditoría ──────────────────────────────────────────────────────
  INSERT INTO compra_correcciones (
    club_id, compra_id, gasto_id,
    items_anteriores, items_nuevos,
    totales_anteriores, totales_nuevos,
    motivo, usuario_id
  ) VALUES (
    v_club_id, p_compra_id, v_gasto.id,
    v_items_antes,
    (SELECT COALESCE(jsonb_agg(to_jsonb(ci.*) ORDER BY ci.id), '[]'::jsonb)
     FROM compra_items ci WHERE ci.compra_id = p_compra_id),
    jsonb_build_object(
      'neto', v_compra.monto_neto, 'iva', v_compra.monto_iva,
      'total', v_compra.monto_total,
      'monto_gasto', v_monto_gasto_antes
    ),
    jsonb_build_object(
      'neto', v_monto_neto, 'iva', v_monto_iva,
      'total', v_monto_total, 'monto_gasto', v_monto_gasto
    ),
    NULLIF(TRIM(COALESCE(p_motivo, '')), ''),
    v_usuario_id
  );

  SELECT * INTO v_compra FROM compras WHERE id = p_compra_id;
  RETURN v_compra;
END;
$$;

COMMENT ON FUNCTION fn_corregir_oc_recepcionada(BIGINT, JSONB, TEXT) IS
  'Corrige los ítems de una OC ya recepcionada (0208): reemplaza
   compra_items, movimientos_stock y productos.costo (PPP descontaminado),
   recalcula gastos.monto y redistribuye las cuotas NO PAGADAS (anticipo
   conserva monto, regulares reparten el resto). Guardas: admin, estado
   recibida, sin cuotas pagadas, stock no negativo, anticipo < total.
   Auditoría en compra_correcciones. Atómica.';

GRANT EXECUTE ON FUNCTION fn_corregir_oc_recepcionada(BIGINT, JSONB, TEXT)
  TO authenticated;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ============================================================================
-- FIN 0208 — verificación sugerida:
--   1. OC recibida con ítem equivocado → corregir → stock del producto
--      viejo baja, el nuevo sube, productos.costo se recalcula.
--   2. Con una cuota pagada → error pidiendo anular el pago primero.
--   3. compra_correcciones guarda el antes/después.
-- ============================================================================
