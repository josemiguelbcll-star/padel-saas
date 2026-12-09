-- ============================================================================
-- 0199: Invitaciones y solicitudes de partido abierto vencen a las 24 hs
-- ============================================================================
--
-- Problema reportado: una invitación a un partido abierto quedaba
-- "pendiente" para siempre — el invitado podía aceptarla días después
-- (incluso con el partido ya jugado), porque partido_participantes no
-- tenía ningún control de vencimiento.
--
-- Regla nueva (aplica a TODA respuesta pendiente: invitación del
-- organizador y solicitud de unión del jugador):
--   - La fila pendiente vence a las 24 hs de creada (creado_en).
--   - Además, no se puede confirmar una participación si el partido ya
--     empezó (reserva.fecha+hora_inicio o fecha_manual+hora_inicio_manual).
--
-- Implementación: trigger BEFORE UPDATE sobre partido_participantes que
-- solo actúa cuando confirmado pasa de FALSE a TRUE (aceptar). Rechazar
-- borra la fila, así que no se ve afectado.
--
-- Limpieza inicial: borra las filas pendientes ya vencidas para que no
-- queden basura en la tabla (las queries del frontend además las filtran).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Función de validación
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_validar_respuesta_participante()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inicio_partido TIMESTAMPTZ;
  v_antiguedad INTERVAL;
BEGIN
  -- Solo nos importa el momento en que algo pendiente pasa a confirmado.
  IF NOT (NEW.confirmado = TRUE AND OLD.confirmado = FALSE) THEN
    RETURN NEW;
  END IF;

  -- ¿El partido ya empezó? (reserva con fecha+hora, o datos manuales)
  SELECT COALESCE(
           r.fecha::timestamp + r.hora_inicio,
           p.fecha_manual::timestamp + p.hora_inicio_manual
         )
    INTO v_inicio_partido
  FROM public.partidos_abiertos p
  LEFT JOIN public.reservas r ON r.id = p.reserva_id
  WHERE p.id = NEW.partido_abierto_id;

  IF v_inicio_partido IS NOT NULL AND v_inicio_partido < NOW() THEN
    RAISE EXCEPTION 'El partido ya empezó o pasó; la invitación ya no es válida.';
  END IF;

  -- ¿La invitación/solicitud tiene más de 24 hs?
  -- creado_en NULL = fila vieja sin timestamp → se trata como vencida.
  IF OLD.creado_en IS NULL
     OR OLD.creado_en < NOW() - INTERVAL '24 hours' THEN
    IF OLD.solicitado_by = 'organizador' THEN
      RAISE EXCEPTION 'La invitación venció (24 h). Pedile al organizador que te vuelva a invitar.';
    ELSE
      RAISE EXCEPTION 'La solicitud venció (24 h). Pedile al organizador que te vuelva a invitar.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

COMMENT ON FUNCTION public.fn_validar_respuesta_participante() IS
  'Valida que una participación pendiente (invitación del organizador o
   solicitud del jugador) no se confirme vencida: máx. 24 hs desde
   creado_en y nunca después del inicio del partido. 0199.';

DROP TRIGGER IF EXISTS trg_validar_respuesta_participante ON public.partido_participantes;
CREATE TRIGGER trg_validar_respuesta_participante
  BEFORE UPDATE ON public.partido_participantes
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_validar_respuesta_participante();


-- ----------------------------------------------------------------------------
-- 2. Limpieza inicial: borra pendientes ya vencidos (>24 hs) o de partidos
--    que ya empezaron.
-- ----------------------------------------------------------------------------
DELETE FROM public.partido_participantes pp
USING public.partidos_abiertos p
LEFT JOIN public.reservas r ON r.id = p.reserva_id
WHERE pp.partido_abierto_id = p.id
  AND pp.confirmado = FALSE
  AND (
    pp.creado_en IS NULL
    OR pp.creado_en < NOW() - INTERVAL '24 hours'
    OR COALESCE(
         r.fecha::timestamp + r.hora_inicio,
         p.fecha_manual::timestamp + p.hora_inicio_manual
       ) < NOW()
  );

COMMIT;

NOTIFY pgrst, 'reload schema';
