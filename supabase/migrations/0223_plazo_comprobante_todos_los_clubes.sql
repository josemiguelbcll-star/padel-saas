-- ============================================================================
-- 0223_plazo_comprobante_todos_los_clubes.sql
--
-- CORRER RECIÉN CUANDO EL CÓDIGO DE 0222 ESTÉ PUBLICADO EN PRODUCCIÓN.
-- Activa para todos los clubes el plazo de 1 hora para subir el comprobante.
-- Solo afecta a las reservas nuevas.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_plazo_comprobante(p_club_id BIGINT)
RETURNS INTERVAL
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT INTERVAL '1 hour';
$$;
