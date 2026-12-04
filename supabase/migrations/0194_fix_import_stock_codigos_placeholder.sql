-- ============================================================================
-- 0194: Fix matching de fn_importar_stock_excel (códigos placeholder y variantes)
-- ============================================================================
--
-- Problema detectado tras correr 0193 con el archivo real del club:
--   - 164 de 465 filas traen codigo 'S/C' (="sin código"). La 0193 matcheaba
--     SOLO por codigo → todas las filas 'S/C' actualizaron UN mismo producto:
--     ~160 variantes nunca se crearon.
--   - Códigos de modelo (ej. 'DF J162') se repiten en todas las variantes
--     (talle/color) del mismo producto → match por código solo también
--     fusiona variantes distintas.
--
-- Nueva regla de match (en orden):
--   1. codigo "placeholder" (S/C, N/A, SIN CODIGO, -, etc.) → se trata como
--      NULL y se usa el match clásico nombre + talla + color.
--   2. Con código real: match por codigo + nombre + talla + color (la
--      identidad completa del variante). Si no existe → INSERT nuevo.
--   3. Sin código: nombre + talla + color (comportamiento histórico).
-- ============================================================================

BEGIN;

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
  v_codigo_raw TEXT;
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
    v_codigo_raw := NULLIF(TRIM(COALESCE(v_elem->>'codigo', '')), '');

    -- Códigos placeholder = "sin código" → tratar como NULL.
    IF v_codigo_raw IS NOT NULL AND v_codigo_raw ~* '^(s/?\s*c|n/?\s*a|sin\s*cod(igo)?|s/?\s*cod(igo)?|-|—)$' THEN
      v_codigo := NULL;
    ELSE
      v_codigo := v_codigo_raw;
    END IF;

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

    IF v_codigo IS NOT NULL THEN
      -- Match por identidad completa: codigo + nombre + variante.
      -- Dos SKUs distintos pueden compartir nombre+talle+color, y un mismo
      -- código de modelo se repite en todas las variantes → hay que exigir
      -- las cuatro claves para no fusionar ni duplicar.
      SELECT id INTO v_producto_id
      FROM public.productos
      WHERE club_id = v_club_id
        AND LOWER(TRIM(codigo)) = LOWER(v_codigo)
        AND LOWER(TRIM(nombre)) = LOWER(v_nombre)
        AND (
          (v_talla IS NULL AND talla IS NULL)
          OR (v_talla IS NOT NULL AND LOWER(TRIM(talla)) = LOWER(v_talla))
        )
        AND (
          (v_color IS NULL AND color IS NULL)
          OR (v_color IS NOT NULL AND LOWER(TRIM(color)) = LOWER(v_color))
        )
      LIMIT 1;
    ELSE
      -- Sin código: match clásico nombre + talla + color.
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
