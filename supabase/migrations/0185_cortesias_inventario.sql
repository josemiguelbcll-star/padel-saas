-- ============================================================================
-- 0185 — Cortesías de inventario
--
-- Permite registrar entregas de productos sin cargo (cortesías): se eligen
-- productos y cantidades, se descuenta stock con fuente='cortesia' y queda
-- registro de quién la entregó, el costo incurrido y observaciones.
--
-- Piezas:
--   1. CHECKs de movimientos_stock: nueva fuente 'cortesia' (salida < 0).
--   2. movimientos_stock.cortesia_id → link al movimiento que la originó.
--   3. Tablas cortesias (cabecera) + cortesia_items (líneas con snapshot
--      de costo unitario — el costo histórico no se rompe si cambia el
--      precio de compra después).
--   4. RPC fn_registrar_cortesia(p_items jsonb, p_entregado_por, p_observaciones):
--      atómica — valida stock, descuenta y registra en una transacción.
--   5. RLS: SELECT para usuarios del club; INSERT solo vía RPC
--      (SECURITY DEFINER, mismo patrón que fn_ajustar_stock).
-- ============================================================================

-- ============================================================================
-- 1. CHECKs de movimientos_stock: nueva fuente 'cortesia'
-- ============================================================================
ALTER TABLE movimientos_stock
  DROP CONSTRAINT IF EXISTS mov_stock_fuente_enum;
ALTER TABLE movimientos_stock
  ADD CONSTRAINT mov_stock_fuente_enum CHECK (
    fuente IN (
      'compra_manual', 'venta', 'ajuste', 'ajuste_manual',
      'compra_bot_whatsapp', 'consumo_turno', 'reposicion_consumo',
      'consumo_clase', 'reposicion_consumo_clase', 'anulacion_venta',
      'mesa_consumo', 'reposicion_mesa_consumo', 'cortesia'
    )
  );

ALTER TABLE movimientos_stock
  DROP CONSTRAINT IF EXISTS mov_stock_coherencia_fuente;
ALTER TABLE movimientos_stock
  ADD CONSTRAINT mov_stock_coherencia_fuente CHECK (
    (fuente = 'venta' AND cantidad < 0 AND venta_id IS NOT NULL)
    OR (fuente = 'anulacion_venta' AND cantidad > 0 AND venta_id IS NOT NULL)
    OR (fuente IN ('consumo_turno', 'consumo_clase', 'mesa_consumo') AND cantidad < 0)
    OR (fuente IN ('reposicion_consumo', 'reposicion_consumo_clase', 'reposicion_mesa_consumo') AND cantidad > 0)
    OR (fuente IN ('compra_manual', 'compra_bot_whatsapp') AND cantidad > 0)
    OR (fuente IN ('ajuste', 'ajuste_manual'))
    OR (fuente = 'cortesia' AND cantidad < 0)
  );

-- ============================================================================
-- 2. Tablas
-- ============================================================================
CREATE TABLE cortesias (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES clubes(id) ON DELETE CASCADE,
  fecha TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Quién entrega la cortesía (nombre libre: puede ser un jugador,
  -- un profesor o alguien del staff — no siempre es usuario del club).
  entregado_por VARCHAR(120) NOT NULL,
  observaciones TEXT,
  -- Quién la registró en el sistema (usuario del club).
  -- REFERENCES usuarios(id) — convención del proyecto: usuarios.id es el
  -- auth.uid() y así PostgREST resuelve el embed usuarios:usuario_id.
  usuario_id UUID REFERENCES usuarios(id),
  -- Suma de (cantidad × costo_unitario) de los items. NULL-safe: los items
  -- sin costo cargado aportan 0 y el frontend avisa que el total es parcial.
  costo_total NUMERIC(12,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_cortesias_club_fecha
  ON cortesias(club_id, fecha DESC);

CREATE TABLE cortesia_items (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES clubes(id) ON DELETE CASCADE,
  cortesia_id BIGINT NOT NULL REFERENCES cortesias(id) ON DELETE CASCADE,
  producto_id BIGINT NOT NULL REFERENCES productos(id),
  -- Snapshots: el historial no se rompe si renombran el producto o
  -- cambia su costo de compra.
  producto_nombre VARCHAR(160) NOT NULL,
  cantidad INT NOT NULL CHECK (cantidad > 0),
  costo_unitario NUMERIC(12,2),
  subtotal NUMERIC(12,2) NOT NULL DEFAULT 0
);

CREATE INDEX idx_cortesia_items_cortesia
  ON cortesia_items(cortesia_id);
CREATE INDEX idx_cortesia_items_producto
  ON cortesia_items(producto_id);

COMMENT ON TABLE cortesias IS
  'Cortesías de inventario: productos entregados sin cargo. El stock se descuenta vía movimientos_stock con fuente=cortesia.';
COMMENT ON TABLE cortesia_items IS
  'Líneas de cada cortesía con snapshot de nombre y costo unitario.';

-- ============================================================================
-- 3. Link movimiento → cortesía
-- ============================================================================
ALTER TABLE movimientos_stock
  ADD COLUMN IF NOT EXISTS cortesia_id BIGINT
  REFERENCES cortesias(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_mov_stock_cortesia
  ON movimientos_stock(cortesia_id)
  WHERE cortesia_id IS NOT NULL;

COMMENT ON COLUMN movimientos_stock.cortesia_id IS
  'FK a la cortesía que originó este movimiento (sólo fuente=cortesia).';

-- ============================================================================
-- 4. RLS
-- ============================================================================
ALTER TABLE cortesias ENABLE ROW LEVEL SECURITY;
ALTER TABLE cortesia_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY "cortesias_select"
ON cortesias FOR SELECT TO authenticated
USING (club_id = current_club_id());

CREATE POLICY "cortesia_items_select"
ON cortesia_items FOR SELECT TO authenticated
USING (club_id = current_club_id());

-- Sin policies de INSERT/UPDATE/DELETE para authenticated: las cortesías
-- solo se crean vía fn_registrar_cortesia (SECURITY DEFINER). Una vez
-- registradas son inmutables (auditoría).

-- ============================================================================
-- 5. RPC fn_registrar_cortesia
--
-- p_items: jsonb array de { "producto_id": int, "cantidad": int }
-- p_entregado_por: texto libre (obligatorio)
-- p_observaciones: texto opcional
--
-- Atómica: valida todo, descuenta stock y registra cabecera + items +
-- movimientos en una sola transacción. Si algo falla no queda nada.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.fn_registrar_cortesia(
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
    RAISE EXCEPTION 'No tenés permisos para registrar cortesías.';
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
  INSERT INTO cortesias (club_id, entregado_por, observaciones, usuario_id, costo_total)
  VALUES (v_club_id, TRIM(p_entregado_por), NULLIF(TRIM(COALESCE(p_observaciones, '')), ''), v_usuario_id, 0)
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

GRANT EXECUTE ON FUNCTION public.fn_registrar_cortesia(JSONB, TEXT, TEXT) TO authenticated;

COMMENT ON FUNCTION public.fn_registrar_cortesia(JSONB, TEXT, TEXT) IS
  'Registra una cortesía de inventario: valida stock de todos los items, descuenta con fuente=cortesia y guarda costo snapshot. Atómica. 0185.';
