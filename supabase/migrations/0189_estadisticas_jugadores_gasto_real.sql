-- ============================================================================
-- 0189_estadisticas_jugadores_gasto_real.sql
--
-- Reescribe fn_estadisticas_jugadores para que el "gasto" de cada jugador
-- sea lo que REALMENTE pagó (suma de sus cobros), no una porción
-- prorrateada del total del turno/venta:
--
--   - reserva_pagos      → jugador vía reserva_jugador_id → reserva_jugadores,
--                          fallback jugador_id. Pagos grupales (sin
--                          atribución) se reparten en partes iguales entre
--                          los jugadores de la reserva. tipo='reembolso'
--                          resta.
--   - clase_cobros       → jugador_id, fallback clase_alumno_id →
--                          clase_ocurrencia_alumnos.jugador_id. Monto real
--                          cobrado = `monto`.
--   - buffet_mesa_cobros → abonos de mesas (0188): jugador_id → monto.
--   - venta_pagos        → jugador_id → monto, menos sus
--                          venta_pagos_reversiones.
--
-- Separa en dos bolsillos para la UI existente:
--   gasto_turnos  = reserva_pagos + clase_cobros
--   gasto_buffet  = buffet_mesa_cobros + venta_pagos − reversiones
--   gasto_total   = suma de ambos
--
-- visitas / ultimo_partido NO cambian (misma lógica de 0160).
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
  -- Cada reserva_pagos se imputa al jugador que la pagó. Los pagos
  -- grupales (sin jugador ni reserva_jugador) se dividen en partes
  -- iguales entre los jugadores participantes de esa reserva.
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
  gasto_turnos_j AS (
    SELECT jugador_id, SUM(monto) AS total
    FROM (
      SELECT jugador_id, monto FROM pagos_reserva
      UNION ALL
      SELECT jugador_id, monto FROM pagos_clase
    ) t
    GROUP BY jugador_id
  ),

  gasto_buffet_j AS (
    SELECT jugador_id, SUM(monto) AS total
    FROM (
      SELECT jugador_id, monto FROM pagos_mesa
      UNION ALL
      SELECT jugador_id, monto FROM pagos_venta
    ) t
    GROUP BY jugador_id
  ),

  -- ── Visitas: misma lógica que 0160 (turnos cerrados + clases) ──────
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
    SELECT jugador_id, fecha FROM participantes_turno
    UNION ALL
    SELECT jugador_id, fecha FROM clases_part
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
    SELECT jugador_id, COUNT(*)::BIGINT AS cant_visitas, MAX(fecha) AS max_fecha
    FROM todas_visitas
    GROUP BY jugador_id
  ) tv ON tv.jugador_id = j.id
  LEFT JOIN gasto_turnos_j gt ON gt.jugador_id = j.id
  LEFT JOIN gasto_buffet_j gb ON gb.jugador_id = j.id
  WHERE j.club_id = v_club_id;
END;
$$;

GRANT EXECUTE ON FUNCTION fn_estadisticas_jugadores() TO authenticated;

NOTIFY pgrst, 'reload schema';
