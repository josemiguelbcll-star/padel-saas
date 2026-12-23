-- ============================================================================
-- 0217 — Bloquear borrado de persona de turno con pagos asociados
--
-- Bug real (reserva 20349, pago 8073): se cobró $14.500 a una persona del
-- turno, luego esa persona fue eliminada de reserva_jugadores. La FK
-- reserva_pagos.reserva_jugador_id es ON DELETE SET NULL → el pago quedó
-- huérfano y el frontend lo atribuyó al titular → "Francisco pagó $14.500"
-- aunque el club dice que no pasó nada.
--
-- Solución: BEFORE DELETE en reserva_jugadores que rechaza el borrado si la
-- persona tiene cobros (reserva_pagos.reserva_jugador_id). El usuario debe
-- primero eliminar/corregir los pagos desde el detalle del turno.
-- ============================================================================

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_bloquear_borrar_persona_con_pagos()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pagos BIGINT;
BEGIN
  SELECT COUNT(*) INTO v_pagos
  FROM public.reserva_pagos
  WHERE reserva_jugador_id = OLD.id;

  IF v_pagos > 0 THEN
    RAISE EXCEPTION
      'No se puede quitar a esta persona: tiene % cobro(s) registrado(s) en este turno. Eliminá o corregí los pagos primero desde "Personas del turno".',
      v_pagos;
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_bloquear_borrar_persona_con_pagos ON public.reserva_jugadores;
CREATE TRIGGER trg_bloquear_borrar_persona_con_pagos
  BEFORE DELETE ON public.reserva_jugadores
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_bloquear_borrar_persona_con_pagos();

COMMIT;
