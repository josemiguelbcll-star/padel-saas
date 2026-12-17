-- ============================================================================
-- 0209 — fn_corregir_oc_recepcionada: soporta cuotas ya pagadas
-- ----------------------------------------------------------------------------
-- 0208 bloqueaba la corrección si CUALQUIER cuota del gasto tenía
-- fecha_pago. Demasiado estricto: si el proveedor ya cobró el anticipo o
-- una cuota, la corrección igual tiene que poder hacerse — el pago es
-- historia (ya tocó cuenta/caja y no se toca), lo que cambia es la DEUDA
-- pendiente.
--
-- Nueva regla de redistribución:
--   * Cuotas PAGADAS (fecha_pago NOT NULL): no se tocan — monto, medio,
--     cuenta y turno quedan como están (la plata se movió de verdad).
--   * Cuota ANTICIPO no paga: conserva su monto (es un compromiso fijo).
--   * Cuotas REGULARES no pagas: reparten el remanente
--       remanente = nuevo_total_con_iva − monto_fijo
--     donde monto_fijo = SUM(cuotas pagas) + SUM(anticipo no pago).
--     Partes iguales, la última absorbe el residuo (igual que 0063).
--
-- Guardas:
--   * remanente > 0 si hay cuotas por redistribuir (si lo ya pagado +
--     anticipo cubre o supera el nuevo total → error).
--   * Si NO hay cuotas regulares sin pagar y remanente <> 0 → error.
--   * Resto de las guardas de 0208 igual: admin, estado recibida,
--     stock no negativo, producto válido.
--
-- El resto de la función es IDÉNTICO a 0208 (items, stock, PPP, gasto,
-- auditoría).
-- ============================================================================

BEGIN;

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
  v_pids BIGINT[];
  v_bultos INT[];
  v_und_por_bulto INT[];
  v_costos_por_bulto DECIMAL(12,2)[];
  v_tasas_iva DECIMAL(5,2)[];
  v_nuevos_costos DECIMAL(12,2)[];
  v_i INT;
  v_n INT;
  v_producto productos;
  v_cant INT;
  v_costo_unit_neto DECIMAL(12,2);
  v_subtotal_neto DECIMAL(12,2);
  v_subtotal_iva DECIMAL(12,2);
  v_subtotal_total DECIMAL(12,2);
  v_costo_unit_ppp DECIMAL(12,2);
  v_monto_neto DECIMAL(12,2) := 0;
  v_monto_iva DECIMAL(12,2) := 0;
  v_monto_total DECIMAL(12,2) := 0;
  v_monto_gasto DECIMAL(12,2);
  v_obs_gasto TEXT;
  v_items_antes JSONB;
  v_qty_vieja INT;
  v_ppp_viejo DECIMAL(12,2);
  v_stock_ahora INT;
  v_stock_nuevo INT;
  v_costo_ahora DECIMAL(12,2);
  v_costo_nuevo DECIMAL(12,2);
  v_valor_ajuste DECIMAL(14,2);
  -- 0209: redistribución consciente de pagos
  v_monto_fijo DECIMAL(12,2) := 0;      -- cuotas pagas + anticipo no pago
  v_cuotas_pagas INT := 0;
  v_cuotas_a_redistribuir INT := 0;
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
    RAISE EXCEPTION 'La corrección tiene que tener al menos un ítem. Si la recepción fue un error total, gestioná la devolución con el proveedor.';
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

  -- ── Gasto + lock de cuotas (consistente vs fn_pagar_cuota) ──────────
  SELECT * INTO v_gasto FROM gastos
  WHERE id = v_compra.gasto_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El gasto vinculado a la OC no existe.';
  END IF;

  PERFORM 1 FROM gasto_cuotas
  WHERE gasto_id = v_gasto.id AND club_id = v_club_id
  FOR UPDATE;

  -- ── 0209: montos fijos vs redistribuibles ───────────────────────────
  -- Fijo = cuotas ya pagas (historia, no se tocan) + anticipo no pago
  -- (compromiso). Redistribuible = cuotas regulares sin pagar.
  SELECT
    COALESCE(SUM(gc.monto) FILTER (
      WHERE gc.fecha_pago IS NOT NULL OR gc.es_anticipo
    ), 0),
    COUNT(*) FILTER (WHERE gc.fecha_pago IS NOT NULL),
    COUNT(*) FILTER (WHERE gc.fecha_pago IS NULL AND NOT gc.es_anticipo)
  INTO v_monto_fijo, v_cuotas_pagas, v_cuotas_a_redistribuir
  FROM gasto_cuotas gc
  WHERE gc.gasto_id = v_gasto.id AND club_id = v_club_id;

  IF v_monto_fijo >= v_monto_total THEN
    RAISE EXCEPTION
      'Entre lo ya pagado y el anticipo ($%) ya se cubre o supera el nuevo total con IVA ($%). La corrección no puede dejar la deuda negativa — revisá los montos.',
      v_monto_fijo, v_monto_total;
  END IF;

  v_resto := v_monto_total - v_monto_fijo;

  IF v_cuotas_a_redistribuir = 0 AND v_resto <> 0 THEN
    RAISE EXCEPTION
      'Esta OC no tiene cuotas regulares pendientes para absorber el nuevo total ($% restantes). Ajustá las cuotas a mano desde Cuentas por Pagar.',
      v_resto;
  END IF;

  -- ── Recalcular stock y costo PPP por producto afectado ─────────────
  FOR v_i IN 1..v_n LOOP
    SELECT * INTO v_producto FROM productos WHERE id = v_pids[v_i];

    SELECT COALESCE(SUM((e->>'cantidad')::INT), 0),
           COALESCE(AVG((e->>'costo_unitario_ppp')::DECIMAL(12,2)), 0)
    INTO v_qty_vieja, v_ppp_viejo
    FROM jsonb_array_elements(v_items_antes) e
    WHERE (e->>'producto_id')::BIGINT = v_producto.id;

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
      v_costo_nuevo := CASE WHEN v_cant > 0 THEN v_nuevos_costos[v_i] ELSE v_costo_ahora END;
    ELSE
      v_valor_ajuste :=
        v_stock_ahora::DECIMAL * v_costo_ahora
        - v_qty_vieja::DECIMAL * v_ppp_viejo
        + v_cant::DECIMAL * v_nuevos_costos[v_i];
      v_costo_nuevo := ROUND(v_valor_ajuste / v_stock_nuevo::DECIMAL, 2);
      IF v_costo_nuevo < 0 THEN v_costo_nuevo := 0; END IF;
    END IF;

    UPDATE productos SET costo = v_costo_nuevo WHERE id = v_producto.id;
  END LOOP;

  -- Productos que estaban en la recepción vieja y NO están en la nueva.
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
        v_costo_n := v_costo_a;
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

  -- ── 0209: redistribuir SOLO las cuotas regulares sin pagar ─────────
  IF v_cuotas_a_redistribuir > 0 THEN
    v_cuota_base := ROUND(v_resto / v_cuotas_a_redistribuir::DECIMAL, 2);
    IF v_cuota_base <= 0 THEN
      RAISE EXCEPTION
        'El remanente a distribuir ($%) es muy chico para % cuota(s). Ajustá las cuotas a mano desde Cuentas por Pagar.',
        v_resto, v_cuotas_a_redistribuir;
    END IF;
    v_idx := 0;
    FOR v_gc IN
      SELECT id
      FROM gasto_cuotas
      WHERE gasto_id = v_gasto.id AND club_id = v_club_id
        AND fecha_pago IS NULL
        AND NOT es_anticipo
      ORDER BY numero
    LOOP
      v_idx := v_idx + 1;
      IF v_idx = v_cuotas_a_redistribuir THEN
        v_cuota_actual := v_resto - v_cuota_base * (v_cuotas_a_redistribuir - 1);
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
      'total', v_monto_total, 'monto_gasto', v_monto_gasto,
      'cuotas_pagas_conservadas', v_cuotas_pagas,
      'monto_fijo', v_monto_fijo
    ),
    NULLIF(TRIM(COALESCE(p_motivo, '')), ''),
    v_usuario_id
  );

  SELECT * INTO v_compra FROM compras WHERE id = p_compra_id;
  RETURN v_compra;
END;
$$;

COMMENT ON FUNCTION fn_corregir_oc_recepcionada(BIGINT, JSONB, TEXT) IS
  'Corrige los ítems de una OC ya recepcionada (0208/0209): reemplaza
   compra_items, movimientos_stock y productos.costo (PPP descontaminado),
   recalcula gastos.monto y redistribuye las cuotas REGULARES NO PAGAS
   sobre el remanente (total_nuevo − cuotas_pagas − anticipo). Las cuotas
   pagas y el anticipo no pago conservan su monto. Guardas: admin, estado
   recibida, stock no negativo, fijo < total. Auditoría en
   compra_correcciones. Atómica.';

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ============================================================================
-- FIN 0209 — verificación sugerida:
--   1. OC recibida con anticipo pago → corregir ítems → el anticipo queda
--      igual, las cuotas regulares reparten el nuevo remanente.
--   2. Si lo pagado + anticipo >= nuevo total → error claro.
--   3. compra_correcciones registra montos fijos y redistribuidos.
-- ============================================================================
