-- ============================================================================
-- 0215_estadisticas_jugadores_fix_ambigua.sql
--
-- Fix: fn_estadisticas_jugadores fallaba SIEMPRE con
--   42702: column reference "jugador_id" is ambiguous
-- porque los OUT parameters de RETURNS TABLE(jugador_id ...) colisionan con
-- las columnas jugador_id de las tablas en las referencias SIN calificar
-- (SELECT jugador_id FROM pagos_reserva, GROUP BY jugador_id, etc.).
--
-- El error se detecta en la PRIMERA ejecución (plpgsql valida lazy), por eso
-- la migración 0189 se aplicó "bien" pero el RPC nunca funcionó y el frontend
-- mostraba todo en cero (el error se ignoraba en useJugadores — ya corregido
-- para propagarlo).
--
-- Fix: calificar TODAS las referencias a jugador_id/fecha con el alias de la
-- tabla/CTE correspondiente. Misma lógica y mismos resultados que 0189.
-- ============================================================================

CREATE OR REPLACE FUNCTION fn_estadisticas_jugadores()
RETURNS TABLE (
  jugador_id BIGINT,
  visitas BIGINT,
  gasto_turnos DECIMAL(12,2),
  gasto_buffet DECIMAL(12,2),
  gasto_total DECIMAL(12,2),
  ultimo_partido DATE
)
LANGUAGE plpgsql
SECURITY INVOKER
STABLE
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
BEGIN
  v_club_id := current_club_id();
  IF v_club_id IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH
  -- ── 1) Cobros de reservas: atribución individual real ──────────────
  pagos_reserva AS (
    SELECT
      COALESCE(rj.jugador_id, rp.jugador_id) AS jugador_id,
      CASE WHEN rp.tipo = 'reembolso' THEN -rp.monto ELSE rp.monto END AS monto
    FROM reserva_pagos rp
    LEFT JOIN reserva_jugadores rj ON rj.id = rp.reserva_jugador_id
    WHERE rp.club_id = v_club_id
      AND COALESCE(rj.jugador_id, rp.jugador_id) IS NOT NULL
    UNION ALL
    -- Pagos grupales: se reparten entre los jugadores de la reserva.
    SELECT
      rj2.jugador_id,
      (CASE WHEN rp.tipo = 'reembolso' THEN -rp.monto ELSE rp.monto END)
        / GREATEST(
            COALESCE(
              (SELECT COUNT(*) FROM reserva_jugadores x
               WHERE x.reserva_id = rp.reserva_id AND x.jugador_id IS NOT NULL),
              0
            ),
            1
          ) AS monto
    FROM reserva_pagos rp
    JOIN reserva_jugadores rj2 ON rj2.reserva_id = rp.reserva_id
    WHERE rp.club_id = v_club_id
      AND rp.jugador_id IS NULL
      AND rp.reserva_jugador_id IS NULL
      AND rj2.jugador_id IS NOT NULL
  ),

  -- ── 2) Cobros de clases (por alumno o por jugador directo) ─────────
  pagos_clase AS (
    SELECT
      COALESCE(cc.jugador_id, coa.jugador_id) AS jugador_id,
      cc.monto AS monto
    FROM clase_cobros cc
    LEFT JOIN clase_ocurrencia_alumnos coa ON coa.id = cc.clase_alumno_id
    WHERE cc.club_id = v_club_id
      AND COALESCE(cc.jugador_id, coa.jugador_id) IS NOT NULL
  ),

  -- ── 3) Abonos de mesas buffet (0188) ────────────────────────────────
  pagos_mesa AS (
    SELECT mc.jugador_id, mc.monto
    FROM buffet_mesa_cobros mc
    WHERE mc.club_id = v_club_id
      AND mc.jugador_id IS NOT NULL
  ),

  -- ── 4) Pagos de ventas POS (mostrador / cierre de mesa) ─────────────
  pagos_venta AS (
    SELECT vp.jugador_id, vp.monto
    FROM venta_pagos vp
    WHERE vp.club_id = v_club_id
      AND vp.jugador_id IS NOT NULL
    UNION ALL
    -- Reversiones: restan lo que se devolvió de pagos de ese jugador.
    SELECT vp.jugador_id, -r.monto
    FROM venta_pagos_reversiones r
    JOIN venta_pagos vp ON vp.id = r.venta_pago_id
    WHERE r.club_id = v_club_id
      AND vp.jugador_id IS NOT NULL
  ),

  -- ── Totales por jugador y bolsillo ─────────────────────────────────
  -- NOTA: todas las referencias van calificadas con el alias para no
  -- chocar con los OUT parameters (jugador_id, visitas, etc.).
  gasto_turnos_j AS (
    SELECT t.jugador_id, SUM(t.monto) AS total
    FROM (
      SELECT pr.jugador_id, pr.monto FROM pagos_reserva pr
      UNION ALL
      SELECT pc.jugador_id, pc.monto FROM pagos_clase pc
    ) t
    GROUP BY t.jugador_id
  ),

  gasto_buffet_j AS (
    SELECT t.jugador_id, SUM(t.monto) AS total
    FROM (
      SELECT pm.jugador_id, pm.monto FROM pagos_mesa pm
      UNION ALL
      SELECT pv.jugador_id, pv.monto FROM pagos_venta pv
    ) t
    GROUP BY t.jugador_id
  ),

  -- ── Visitas: misma lógica que 0160/0189 (turnos cerrados + clases) ─
  reservas_cerradas AS (
    SELECT r.id AS reserva_id, r.fecha
    FROM reservas r
    WHERE r.club_id = v_club_id
      AND r.cerrado_en IS NOT NULL
      AND r.estado != 'cancelada'
  ),
  participantes_turno AS (
    SELECT DISTINCT rj.jugador_id, rc.fecha
    FROM reservas_cerradas rc
    JOIN reserva_jugadores rj ON rj.reserva_id = rc.reserva_id
    WHERE rj.jugador_id IS NOT NULL
    UNION
    SELECT DISTINCT rc.owner_jugador_id AS jugador_id, rc.fecha
    FROM (
      SELECT r.id AS reserva_id, r.fecha, r.jugador_id AS owner_jugador_id
      FROM reservas r
      WHERE r.club_id = v_club_id
        AND r.cerrado_en IS NOT NULL
        AND r.estado != 'cancelada'
    ) rc
    WHERE rc.owner_jugador_id IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM reserva_jugadores rj WHERE rj.reserva_id = rc.reserva_id
      )
  ),
  clases_part AS (
    SELECT DISTINCT coa.jugador_id, coa.fecha
    FROM clase_ocurrencia_alumnos coa
    LEFT JOIN clase_ocurrencias co
      ON co.clase_id = coa.clase_id
     AND co.fecha = coa.fecha
     AND co.club_id = coa.club_id
    WHERE coa.club_id = v_club_id
      AND coa.jugador_id IS NOT NULL
      AND coa.fecha <= CURRENT_DATE
      AND (co.estado IS NULL OR co.estado NOT IN ('cancelada', 'liberada'))
  ),
  todas_visitas AS (
    SELECT pt.jugador_id, pt.fecha FROM participantes_turno pt
    UNION ALL
    SELECT cp.jugador_id, cp.fecha FROM clases_part cp
  )

  SELECT
    j.id AS jugador_id,
    COALESCE(tv.cant_visitas, 0)::BIGINT AS visitas,
    COALESCE(gt.total, 0)::DECIMAL(12,2) AS gasto_turnos,
    COALESCE(gb.total, 0)::DECIMAL(12,2) AS gasto_buffet,
    (COALESCE(gt.total, 0) + COALESCE(gb.total, 0))::DECIMAL(12,2) AS gasto_total,
    tv.max_fecha AS ultimo_partido
  FROM jugadores j
  LEFT JOIN (
    SELECT tv2.jugador_id, COUNT(*)::BIGINT AS cant_visitas, MAX(tv2.fecha) AS max_fecha
    FROM todas_visitas tv2
    GROUP BY tv2.jugador_id
  ) tv ON tv.jugador_id = j.id
  LEFT JOIN gasto_turnos_j gt ON gt.jugador_id = j.id
  LEFT JOIN gasto_buffet_j gb ON gb.jugador_id = j.id
  WHERE j.club_id = v_club_id;
END;
$$;

GRANT EXECUTE ON FUNCTION fn_estadisticas_jugadores() TO authenticated;

NOTIFY pgrst, 'reload schema';
