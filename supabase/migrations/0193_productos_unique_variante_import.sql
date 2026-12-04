-- ============================================================================
-- 0193: Unique de productos por variante (nombre+talle+color+codigo)
--        + fix matching de fn_importar_stock_excel
-- ============================================================================
--
-- Problema: `productos_unique_nombre_por_club` (0009) es UNIQUE sobre
-- (club_id, lower(nombre)) — de antes de que existieran talla/color/codigo
-- (0157, 0175). Un Excel con variantes ("MEDIAS SOX ARGENTINA" en M/L,
-- blanco/azul, distintos códigos) explotaba con 23505 al importar.
--
-- Fix:
--   1. Nuevo índice único que incluye las variantes. Los productos sin
--      variante se comportan igual que antes (nombre único por club).
--   2. fn_importar_stock_excel: cuando el Excel trae `codigo`, el match es
--      SOLO por código — antes el fallback nombre+talla+color ignoraba el
--      código y podía actualizar el producto equivocado (mismo nombre y
--      variante, distinto SKU).
-- ============================================================================

BEGIN;

-- 1. Reemplazar el índice único por la versión con variantes.
DROP INDEX IF EXISTS productos_unique_nombre_por_club;

CREATE UNIQUE INDEX productos_unique_variante_por_club
  ON productos (
    club_id,
    lower(nombre),
    COALESCE(lower(NULLIF(btrim(talla), '')), ''),
    COALESCE(lower(NULLIF(btrim(color), '')), ''),
    COALESCE(lower(NULLIF(btrim(codigo), '')), '')
  );

COMMENT ON INDEX productos_unique_variante_por_club IS
  'Un producto por club + nombre + variante (talle/color/codigo). Sin
   variante → equivalente al unique por nombre de 0009.';

-- 2. fn_importar_stock_excel: match por código estricto cuando viene codigo.
CREATE OR REPLACE FUNCTION public.fn_importar_stock_excel(p_productos jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_usuario_id UUID;
  v_elem jsonb;
  v_nombre TEXT;
  v_categoria TEXT;
  v_linea TEXT;
  v_precio NUMERIC;
  v_costo NUMERIC;
  v_stock_deseado INT;
  v_talla TEXT;
  v_color TEXT;
  v_codigo TEXT;
  v_producto_id BIGINT;
  v_stock_actual INT;
  v_diferencia INT;
  v_creados INT := 0;
  v_actualizados INT := 0;
  v_stock_ajustado INT := 0;
  v_sin_cambios_stock INT := 0;
BEGIN
  v_club_id := current_club_id();
  v_usuario_id := auth.uid();

  IF v_club_id IS NULL OR v_usuario_id IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;

  IF NOT (has_user_permission('mostrador', 'crear') OR current_user_rol() IN ('admin', 'vendedor')) THEN
    RAISE EXCEPTION 'No tenés permisos para importar productos.';
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(p_productos)
  LOOP
    v_nombre := TRIM(COALESCE(v_elem->>'nombre', ''));
    IF v_nombre = '' THEN
      CONTINUE;
    END IF;

    v_categoria := LOWER(TRIM(COALESCE(v_elem->>'categoria', 'otros')));
    v_precio := COALESCE((v_elem->>'precio')::numeric, 0);
    v_costo := (v_elem->>'costo')::numeric;
    v_stock_deseado := COALESCE((v_elem->>'stock')::int, 0);
    v_talla := NULLIF(TRIM(COALESCE(v_elem->>'talla', '')), '');
    v_color := NULLIF(TRIM(COALESCE(v_elem->>'color', '')), '');
    v_codigo := NULLIF(TRIM(COALESCE(v_elem->>'codigo', '')), '');

    -- Determinar linea según categoría
    IF v_categoria IN ('articulos_padel', 'vestimenta', 'palas', 'accesorios') THEN
      v_linea := 'shop';
    ELSE
      v_linea := 'buffet';
      IF v_categoria NOT IN ('bebidas', 'snacks', 'comidas', 'otros') THEN
        v_categoria := 'otros';
      END IF;
    END IF;

    v_producto_id := NULL;

    -- Match preferente por código (SKU): si el Excel lo trae, es la clave.
    -- Con código presente NO se usa el fallback por nombre+variante:
    -- dos SKUs distintos pueden compartir nombre+talle+color.
    IF v_codigo IS NOT NULL THEN
      SELECT id INTO v_producto_id
      FROM public.productos
      WHERE club_id = v_club_id
        AND LOWER(TRIM(codigo)) = LOWER(v_codigo)
      LIMIT 1;
    ELSE
      -- Sin código: comportamiento clásico nombre + talla + color.
      SELECT id INTO v_producto_id
      FROM public.productos
      WHERE club_id = v_club_id
        AND LOWER(TRIM(nombre)) = LOWER(v_nombre)
        AND (
          (v_talla IS NULL AND talla IS NULL) OR (LOWER(TRIM(talla)) = LOWER(v_talla))
        )
        AND (
          (v_color IS NULL AND color IS NULL) OR (LOWER(TRIM(color)) = LOWER(v_color))
        )
      LIMIT 1;

      -- Si no coincidió con talla/color y en el input no vinieron talla ni color,
      -- buscar por nombre entre productos sin variante.
      IF v_producto_id IS NULL AND v_talla IS NULL AND v_color IS NULL THEN
        SELECT id INTO v_producto_id
        FROM public.productos
        WHERE club_id = v_club_id
          AND LOWER(TRIM(nombre)) = LOWER(v_nombre)
          AND talla IS NULL AND color IS NULL
        LIMIT 1;
      END IF;
    END IF;

    IF v_producto_id IS NOT NULL THEN
      -- Actualizar producto existente
      UPDATE public.productos
      SET
        precio = v_precio,
        costo = COALESCE(v_costo, costo),
        categoria = v_categoria,
        linea = v_linea,
        talla = COALESCE(v_talla, talla),
        color = COALESCE(v_color, color),
        codigo = COALESCE(v_codigo, codigo),
        activo = true
      WHERE id = v_producto_id;

      v_actualizados := v_actualizados + 1;
    ELSE
      -- Insertar producto nuevo
      INSERT INTO public.productos (
        club_id,
        nombre,
        linea,
        categoria,
        precio,
        costo,
        stock_minimo,
        activo,
        talla,
        color,
        codigo
      ) VALUES (
        v_club_id,
        v_nombre,
        v_linea,
        v_categoria,
        v_precio,
        v_costo,
        0,
        true,
        v_talla,
        v_color,
        v_codigo
      ) RETURNING id INTO v_producto_id;

      v_creados := v_creados + 1;
    END IF;

    -- Calcular stock actual a partir de movimientos_stock
    SELECT COALESCE(SUM(cantidad), 0)
    INTO v_stock_actual
    FROM public.movimientos_stock
    WHERE producto_id = v_producto_id;

    v_diferencia := v_stock_deseado - v_stock_actual;

    IF v_diferencia <> 0 THEN
      INSERT INTO public.movimientos_stock (
        club_id,
        producto_id,
        cantidad,
        fuente,
        observaciones,
        usuario_id
      ) VALUES (
        v_club_id,
        v_producto_id,
        v_diferencia,
        'ajuste',
        'Importación de stock desde Excel',
        v_usuario_id
      );

      v_stock_ajustado := v_stock_ajustado + 1;
    ELSE
      v_sin_cambios_stock := v_sin_cambios_stock + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'creados', v_creados,
    'actualizados', v_actualizados,
    'stock_ajustado', v_stock_ajustado,
    'sin_cambios_stock', v_sin_cambios_stock
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_importar_stock_excel(jsonb) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
