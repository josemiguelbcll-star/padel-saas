-- 0201 — Comprobantes de pago visibles para el club solo 24 hs.
--
-- Regla de producto: el club ve el comprobante que sube el jugador durante
-- 24 horas desde que se recibe; después se elimina (fila + objeto en Storage).
--
-- Se implementa en dos capas:
--   1) RLS: el staff del club solo puede LEER comprobantes de las últimas
--      24 hs. El jugador dueño siempre ve los suyos.
--   2) fn_purgar_comprobantes_expirados(): borra las filas vencidas y sus
--      objetos en storage.objects. Se invoca de forma oportunista desde el
--      frontend del club (useComprobantesMatchgo) cada vez que se listan.
--      Si el proyecto tiene pg_cron habilitado, puede agregarse un cron
--      diario (ver comentario al final).

-- ── 1) Política de lectura con ventana de 24 hs para el club ────────────────
DROP POLICY IF EXISTS reserva_comprobantes_select ON public.reserva_comprobantes;

CREATE POLICY "reserva_comprobantes_select"
  ON public.reserva_comprobantes FOR SELECT TO authenticated
  USING (
    (
      club_id = public.current_club_id()
      AND creado_en > NOW() - INTERVAL '24 hours'
    )
    OR jugador_app_id IN (
      SELECT id FROM public.jugadores_app WHERE auth_user_id = auth.uid()
    )
  );

-- ── 2) Purga de comprobantes vencidos ────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_purgar_comprobantes_expirados()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, storage
AS $$
DECLARE
  v_paths TEXT[];
  v_borrados INTEGER := 0;
BEGIN
  SELECT array_agg(storage_path) INTO v_paths
  FROM public.reserva_comprobantes
  WHERE creado_en <= NOW() - INTERVAL '24 hours';

  IF v_paths IS NULL THEN
    RETURN 0;
  END IF;

  -- Borra los metadatos de Storage (el objeto deja de ser accesible por URL).
  DELETE FROM storage.objects
  WHERE bucket_id = 'comprobantes-pagos'
    AND name = ANY(v_paths);

  DELETE FROM public.reserva_comprobantes
  WHERE creado_en <= NOW() - INTERVAL '24 hours';

  GET DIAGNOSTICS v_borrados = ROW_COUNT;
  RETURN v_borrados;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_purgar_comprobantes_expirados() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_purgar_comprobantes_expirados() TO authenticated;

-- Si el proyecto tiene pg_cron habilitado, descomentar para purga diaria:
-- SELECT cron.schedule('purgar-comprobantes-expirados', '15 3 * * *',
--   'SELECT public.fn_purgar_comprobantes_expirados()');
