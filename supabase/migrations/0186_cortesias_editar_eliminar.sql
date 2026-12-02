-- ============================================================================
-- 0186 — Editar y eliminar cortesías
--
-- Las cortesías dejan de ser inmutables: el usuario puede corregir items,
-- quién entrega u observación, y eliminar la cortesía completa.
--
-- Estrategia (atómica en ambos casos):
--   - Editar: se borran los movimientos_stock vinculados (fuente='cortesia',
--     cortesia_id=X) → el stock "vuelve" al instante dentro de la misma
--     transacción; se validan los nuevos items contra ese stock restaurado;
--     se reinsertan items + movimientos y se actualiza la cabecera.
--   - Eliminar: se borran los movimientos vinculados (stock restaurado),
--     los items (por cascade) y la cabecera.
--
-- Los movimientos de stock de una cortesía son parte del agregado
-- (cortesia_id) — no son auditoría independiente, por eso se eliminan en
-- vez de reversar con ajustes que ensuciarían el libro mayor.
-- ============================================================================

-- ============================================================================
-- 1. RPC fn_actualizar_cortesia
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_actualizar_cortesia(
  p_cortesia_id BIGINT,
  p_items JSONB,
  p_entregado_por TEXT,
  p_observaciones TEXT DEFAULT NULL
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
    RAISE EXCEPTION 'No tenés permisos para editar cortesías.';
  END IF;

  IF p_entregado_por IS NULL OR LENGTH(TRIM(p_entregado_por)) = 0 THEN
    RAISE EXCEPTION 'Indicá quién entrega la cortesía.';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) = 0 THEN
    RAISE EXCEPTION 'La cortesía tiene que tener al menos un producto.';
  END IF;

  SELECT * INTO v_cortesia
  FROM cortesias
  WHERE id = p_cortesia_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La cortesía no existe o no pertenece a tu club.';
  END IF;

  -- Restaurar stock: borrar los movimientos de ESTA cortesía. Al ser la
  -- misma transacción, el stock disponible para los nuevos items ya
  -- incluye lo que la cortesía había descontado.
  DELETE FROM movimientos_stock WHERE cortesia_id = p_cortesia_id;
  DELETE FROM cortesia_items WHERE cortesia_id = p_cortesia_id;

  -- Validar y bloquear TODOS los productos nuevos antes de escribir.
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

  -- Items + movimientos nuevos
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
      v_club_id, p_cortesia_id, v_producto_id, v_producto.nombre,
      v_cantidad, v_costo_unit, v_subtotal
    );

    INSERT INTO movimientos_stock (
      club_id, producto_id, cantidad, fuente, cortesia_id,
      observaciones, usuario_id
    ) VALUES (
      v_club_id, v_producto_id, -v_cantidad, 'cortesia', p_cortesia_id,
      'Cortesía entregada por ' || TRIM(p_entregado_por), v_usuario_id
    );
  END LOOP;

  UPDATE cortesias
  SET entregado_por = TRIM(p_entregado_por),
      observaciones = NULLIF(TRIM(COALESCE(p_observaciones, '')), ''),
      costo_total = v_costo_total
  WHERE id = p_cortesia_id
  RETURNING * INTO v_cortesia;

  RETURN v_cortesia;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_actualizar_cortesia(BIGINT, JSONB, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.fn_actualizar_cortesia(BIGINT, JSONB, TEXT, TEXT) IS
  'Edita una cortesía: restaura stock borrando sus movimientos, valida y descuenta los nuevos items. Atómica. 0186.';

-- ============================================================================
-- 2. RPC fn_eliminar_cortesia
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_eliminar_cortesia(
  p_cortesia_id BIGINT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF NOT has_user_permission('inventario', 'editar')
     AND NOT has_user_permission('configuracion', 'editar')
     AND current_user_rol() NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'No tenés permisos para eliminar cortesías.';
  END IF;

  PERFORM 1 FROM cortesias
  WHERE id = p_cortesia_id AND club_id = v_club_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La cortesía no existe o no pertenece a tu club.';
  END IF;

  -- Los movimientos se borran primero (restauran el stock); items y
  -- cabecera caen por cascade / delete explícito.
  DELETE FROM movimientos_stock WHERE cortesia_id = p_cortesia_id;
  DELETE FROM cortesias WHERE id = p_cortesia_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_eliminar_cortesia(BIGINT) TO authenticated;

COMMENT ON FUNCTION public.fn_eliminar_cortesia(BIGINT) IS
  'Elimina una cortesía y revierte su descuento de stock. Atómica. 0186.';

NOTIFY pgrst, 'reload schema';
