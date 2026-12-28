-- ============================================================================
-- 0218 — Módulo Torneos
--
-- Torneos gestionados desde MatchGo (no solo bloqueo de canchas):
--   - torneos            → cabecera del torneo (formato, estado, token público)
--   - torneo_inscriptos  → cada fila es UNA UNIDAD DE JUEGO (individual o
--                          pareja de dobles: jugador_id + jugador2_id, o
--                          nombre(s) libre(s) si no tienen ficha)
--   - torneo_partidos    → cruces/partidos con horario, cancha, sets y
--                          feeder links (partido_a_id/partido_b_id) para
--                          avanzar ganadores automáticamente.
--
-- RPCs:
--   fn_torneo_generar_cruces        → llaves (eliminación / round robin)
--   fn_torneo_generar_mata_mata     → top 4 del round robin → semifinales
--   fn_torneo_programar_partido     → cancha/fecha/horario con anti-solape
--   fn_torneo_cargar_resultado      → sets/ganador + propaga al siguiente cruce
--   fn_torneo_publico               → JSON público por token (sin login)
--
-- Formatos: 'eliminacion' | 'round_robin' | 'round_robin_mata_mata'
-- Estados:  'borrador' | 'inscripciones' | 'cruces_listos' | 'en_curso' |
--           'finalizado' | 'cancelado'
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. TABLAS
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.torneos (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id) ON DELETE CASCADE,
  nombre TEXT NOT NULL,
  descripcion TEXT,
  formato TEXT NOT NULL DEFAULT 'eliminacion'
    CHECK (formato IN ('eliminacion', 'round_robin', 'round_robin_mata_mata')),
  estado TEXT NOT NULL DEFAULT 'borrador'
    CHECK (estado IN ('borrador','inscripciones','cruces_listos','en_curso','finalizado','cancelado')),
  modo_parejas TEXT NOT NULL DEFAULT 'ambos'
    CHECK (modo_parejas IN ('individual','dobles','ambos')),
  -- Categorías habilitadas. '{}' = todas (un solo cuadro general).
  -- Con 1+ categorías se genera una llave/tabla por categoría.
  categorias TEXT[] NOT NULL DEFAULT '{}'
    CHECK (categorias <@ ARRAY['primera','segunda','tercera','cuarta',
                               'quinta','sexta','septima','octava']::text[]),
  fecha_inicio DATE,
  fecha_fin DATE,
  premio_texto TEXT,
  token_publico TEXT NOT NULL UNIQUE
    DEFAULT replace(gen_random_uuid()::text, '-', ''),
  usuario_alta_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.torneos IS
  '0218: cabecera de torneos del club. token_publico habilita la vista pública /torneo/:token sin login.';

-- Idempotencia: si una versión anterior de esta migración ya creó las
-- tablas, asegurar las columnas nuevas (categorias multi-cuadro).
ALTER TABLE public.torneos
  ADD COLUMN IF NOT EXISTS categorias TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE public.torneos DROP COLUMN IF EXISTS categoria_filtro;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'torneos_categorias_check'
  ) THEN
    ALTER TABLE public.torneos
      ADD CONSTRAINT torneos_categorias_check
      CHECK (categorias <@ ARRAY['primera','segunda','tercera','cuarta',
                                 'quinta','sexta','septima','octava']::text[]);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.torneo_inscriptos (
  id BIGSERIAL PRIMARY KEY,
  torneo_id BIGINT NOT NULL REFERENCES public.torneos(id) ON DELETE CASCADE,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id) ON DELETE CASCADE,
  -- Unidad de juego: 1 jugador (individual) o 2 (dobles). NULL = nombre libre.
  jugador_id BIGINT REFERENCES public.jugadores(id) ON DELETE SET NULL,
  jugador2_id BIGINT REFERENCES public.jugadores(id) ON DELETE SET NULL,
  -- Nombres de exhibición (snapshot: si el jugador se edita después, el
  -- torneo conserva el nombre con que se inscribió).
  nombre TEXT NOT NULL,
  nombre2 TEXT,
  telefono TEXT,
  categoria TEXT
    CHECK (categoria IS NULL OR categoria IN
      ('primera','segunda','tercera','cuarta','quinta','sexta','septima','octava')),
  estado TEXT NOT NULL DEFAULT 'inscripto'
    CHECK (estado IN ('inscripto','baja')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.torneo_inscriptos IS
  '0218: unidad de juego inscripta (individual o pareja). nombre/nombre2 son '
  'snapshot de exhibición; jugador_id/jugador2_id vinculan con la ficha.';

-- Un jugador no puede estar inscripto dos veces activas en el mismo torneo
-- (ni como titular ni como segundo de una pareja).
CREATE UNIQUE INDEX IF NOT EXISTS uq_torneo_insc_jugador
  ON public.torneo_inscriptos (torneo_id, jugador_id)
  WHERE jugador_id IS NOT NULL AND estado = 'inscripto';
CREATE UNIQUE INDEX IF NOT EXISTS uq_torneo_insc_jugador2
  ON public.torneo_inscriptos (torneo_id, jugador2_id)
  WHERE jugador2_id IS NOT NULL AND estado = 'inscripto';

CREATE TABLE IF NOT EXISTS public.torneo_partidos (
  id BIGSERIAL PRIMARY KEY,
  torneo_id BIGINT NOT NULL REFERENCES public.torneos(id) ON DELETE CASCADE,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id) ON DELETE CASCADE,
  fase TEXT NOT NULL DEFAULT 'eliminacion'
    CHECK (fase IN ('grupo','eliminacion')),
  -- Categoría del cuadro al que pertenece el partido ('primera'..'octava'
  -- o 'general' cuando el torneo no define categorías). Permite varias
  -- llaves/tablas independientes dentro del mismo torneo.
  categoria TEXT NOT NULL DEFAULT 'general',
  ronda INT NOT NULL DEFAULT 1,
  numero INT NOT NULL DEFAULT 0,
  es_final BOOLEAN NOT NULL DEFAULT FALSE,
  -- Programación (opcional hasta que se asigna)
  fecha DATE,
  hora_inicio TIME,
  hora_fin TIME,
  duracion_min INT,
  cancha_id BIGINT REFERENCES public.canchas(id) ON DELETE SET NULL,
  estado TEXT NOT NULL DEFAULT 'pendiente'
    CHECK (estado IN ('pendiente','jugado')),
  -- Participantes directos (ronda 1 / round robin / bye)
  inscripto_a_id BIGINT REFERENCES public.torneo_inscriptos(id) ON DELETE SET NULL,
  inscripto_b_id BIGINT REFERENCES public.torneo_inscriptos(id) ON DELETE SET NULL,
  -- Participantes por feeder: el ganador de ese partido ocupa el slot.
  -- Al resolverse, fn_torneo_cargar_resultado copia el ganador a
  -- inscripto_X_id y limpia partido_X_id.
  partido_a_id BIGINT REFERENCES public.torneo_partidos(id) ON DELETE SET NULL,
  partido_b_id BIGINT REFERENCES public.torneo_partidos(id) ON DELETE SET NULL,
  -- Resultado
  sets JSONB,  -- [{"a":6,"b":4},{"a":7,"b":5}]
  ganador_inscripto_id BIGINT REFERENCES public.torneo_inscriptos(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.torneo_partidos IS
  '0218: cruce/partido del torneo. Slot efectivo = COALESCE(inscripto_X_id, '
  'ganador de partido_X_id). sets = array de games por set.';

-- Idempotencia: categoria identifica el cuadro (categoría o 'general').
ALTER TABLE public.torneo_partidos
  ADD COLUMN IF NOT EXISTS categoria TEXT NOT NULL DEFAULT 'general';

CREATE INDEX IF NOT EXISTS idx_torneos_club ON public.torneos (club_id, estado);
CREATE INDEX IF NOT EXISTS idx_torneo_inscriptos_torneo ON public.torneo_inscriptos (torneo_id, estado);
CREATE INDEX IF NOT EXISTS idx_torneo_partidos_torneo ON public.torneo_partidos (torneo_id, fase, ronda);
CREATE INDEX IF NOT EXISTS idx_torneo_partidos_cat ON public.torneo_partidos (torneo_id, categoria, fase, ronda);
CREATE INDEX IF NOT EXISTS idx_torneo_partidos_court ON public.torneo_partidos (cancha_id, fecha)
  WHERE cancha_id IS NOT NULL AND fecha IS NOT NULL;

-- ============================================================================
-- 2. RLS
-- ============================================================================

ALTER TABLE public.torneos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.torneo_inscriptos ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.torneo_partidos ENABLE ROW LEVEL SECURITY;

-- has_user_permission ya devuelve TRUE para admin y plataforma admin.
-- 'torneos' se suma al fallback legacy de vendedor (ver §2 al final).
-- DROP previo: la migración es re-ejecutable (CREATE POLICY no tiene IF NOT EXISTS).

DROP POLICY IF EXISTS "torneos_select" ON public.torneos;
DROP POLICY IF EXISTS "torneos_insert" ON public.torneos;
DROP POLICY IF EXISTS "torneos_update" ON public.torneos;
DROP POLICY IF EXISTS "torneos_delete" ON public.torneos;
DROP POLICY IF EXISTS "torneo_inscriptos_select" ON public.torneo_inscriptos;
DROP POLICY IF EXISTS "torneo_inscriptos_insert" ON public.torneo_inscriptos;
DROP POLICY IF EXISTS "torneo_inscriptos_update" ON public.torneo_inscriptos;
DROP POLICY IF EXISTS "torneo_inscriptos_delete" ON public.torneo_inscriptos;
DROP POLICY IF EXISTS "torneo_partidos_select" ON public.torneo_partidos;
DROP POLICY IF EXISTS "torneo_partidos_insert" ON public.torneo_partidos;
DROP POLICY IF EXISTS "torneo_partidos_update" ON public.torneo_partidos;
DROP POLICY IF EXISTS "torneo_partidos_delete" ON public.torneo_partidos;

CREATE POLICY "torneos_select" ON public.torneos FOR SELECT TO authenticated
  USING (club_id = current_club_id() AND has_user_permission('torneos','ver'));
CREATE POLICY "torneos_insert" ON public.torneos FOR INSERT TO authenticated
  WITH CHECK (club_id = current_club_id() AND has_user_permission('torneos','editar'));
CREATE POLICY "torneos_update" ON public.torneos FOR UPDATE TO authenticated
  USING (club_id = current_club_id() AND has_user_permission('torneos','editar'))
  WITH CHECK (club_id = current_club_id() AND has_user_permission('torneos','editar'));
CREATE POLICY "torneos_delete" ON public.torneos FOR DELETE TO authenticated
  USING (club_id = current_club_id() AND has_user_permission('torneos','editar'));

CREATE POLICY "torneo_inscriptos_select" ON public.torneo_inscriptos FOR SELECT TO authenticated
  USING (club_id = current_club_id() AND has_user_permission('torneos','ver'));
CREATE POLICY "torneo_inscriptos_insert" ON public.torneo_inscriptos FOR INSERT TO authenticated
  WITH CHECK (club_id = current_club_id() AND has_user_permission('torneos','editar'));
CREATE POLICY "torneo_inscriptos_update" ON public.torneo_inscriptos FOR UPDATE TO authenticated
  USING (club_id = current_club_id() AND has_user_permission('torneos','editar'))
  WITH CHECK (club_id = current_club_id() AND has_user_permission('torneos','editar'));
CREATE POLICY "torneo_inscriptos_delete" ON public.torneo_inscriptos FOR DELETE TO authenticated
  USING (club_id = current_club_id() AND has_user_permission('torneos','editar'));

CREATE POLICY "torneo_partidos_select" ON public.torneo_partidos FOR SELECT TO authenticated
  USING (club_id = current_club_id() AND has_user_permission('torneos','ver'));
CREATE POLICY "torneo_partidos_insert" ON public.torneo_partidos FOR INSERT TO authenticated
  WITH CHECK (club_id = current_club_id() AND has_user_permission('torneos','editar'));
CREATE POLICY "torneo_partidos_update" ON public.torneo_partidos FOR UPDATE TO authenticated
  USING (club_id = current_club_id() AND has_user_permission('torneos','editar'))
  WITH CHECK (club_id = current_club_id() AND has_user_permission('torneos','editar'));
CREATE POLICY "torneo_partidos_delete" ON public.torneo_partidos FOR DELETE TO authenticated
  USING (club_id = current_club_id() AND has_user_permission('torneos','editar'));

GRANT SELECT, INSERT, UPDATE, DELETE ON public.torneos TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.torneo_inscriptos TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.torneo_partidos TO authenticated;

-- has_user_permission: sumar 'torneos' al fallback legacy de vendedor
-- (misma regla que reservas/noticias/caja: acceso por defecto, el admin
-- puede quitarlo desde Permisos del vendedor).
CREATE OR REPLACE FUNCTION public.has_user_permission(p_modulo TEXT, p_accion TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
STABLE
SET search_path = public
AS $$
DECLARE
  v_rol VARCHAR;
  v_permisos JSONB;
BEGIN
  IF current_user_is_plataforma_admin() THEN
    RETURN TRUE;
  END IF;

  SELECT rol, permisos INTO v_rol, v_permisos
  FROM usuarios
  WHERE id = auth.uid();

  IF v_rol = 'admin' THEN
    RETURN TRUE;
  END IF;

  IF v_rol <> 'vendedor' THEN
    RETURN FALSE;
  END IF;

  IF v_permisos IS NOT NULL
     AND (v_permisos->'modulos'->p_modulo ? p_accion) THEN
    RETURN (v_permisos->'modulos'->p_modulo->>p_accion)::BOOLEAN;
  END IF;

  IF p_modulo IN ('reservas', 'noticias', 'caja', 'mostrador', 'finanzas', 'inventario', 'torneos') THEN
    RETURN TRUE;
  ELSIF p_modulo = 'configuracion' THEN
    RETURN (p_accion = 'ver');
  END IF;

  RETURN FALSE;
END;
$$;

-- ============================================================================
-- 3. HELPERS
-- ============================================================================

-- Rank de categoría para seeding: primera=1 (mejor) ... octava=8, NULL=99.
CREATE OR REPLACE FUNCTION public.fn_torneo_categoria_rank(p_cat TEXT)
RETURNS INT
LANGUAGE sql IMMUTABLE
AS $$
  SELECT CASE p_cat
    WHEN 'primera' THEN 1 WHEN 'segunda' THEN 2 WHEN 'tercera' THEN 3
    WHEN 'cuarta' THEN 4 WHEN 'quinta' THEN 5 WHEN 'sexta' THEN 6
    WHEN 'septima' THEN 7 WHEN 'octava' THEN 8
    ELSE 99 END;
$$;

-- Guardia común: sesión + club + permiso de edición de torneos.
CREATE OR REPLACE FUNCTION public.fn_torneo_guardar()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
BEGIN
  v_club_id := current_club_id();
  IF v_club_id IS NULL OR auth.uid() IS NULL THEN
    RAISE EXCEPTION 'No hay sesión activa.';
  END IF;
  IF NOT has_user_permission('torneos','editar') THEN
    RAISE EXCEPTION 'No tenés permisos para gestionar torneos.';
  END IF;
  RETURN v_club_id;
END;
$$;

-- ============================================================================
-- INSCRIPCIÓN: validaciones anti-duplicado (trigger) + RPC de alta
-- ============================================================================
--
-- Reglas (sólo aplican a filas con estado='inscripto'):
--   1. Un jugador de ficha no puede estar en dos unidades de juego del
--      mismo torneo (ni como titular ni como segundo de una pareja).
--   2. La misma pareja (jugador_id + jugador2_id, en cualquier orden) no
--      puede inscribirse dos veces.
--   3. Un nombre libre no puede repetirse (normalizado: minúsculas/trim,
--      incluye nombre2).
--   4. Si el torneo define categorías, la inscripción debe tener una de
--      ellas.
-- El trigger corre también ante INSERT/UPDATE directos (la UI usa el RPC,
-- pero RLS permite escritura directa).

CREATE OR REPLACE FUNCTION public.fn_torneo_insc_validar()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_torneo public.torneos;
  v_otra public.torneo_inscriptos;
  v_key TEXT;
BEGIN
  IF NEW.estado <> 'inscripto' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_torneo FROM torneos WHERE id = NEW.torneo_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El torneo no existe.';
  END IF;
  IF v_torneo.estado IN ('finalizado','cancelado') THEN
    RAISE EXCEPTION 'El torneo está % y no admite inscripciones.', v_torneo.estado;
  END IF;

  -- 4) Categoría obligatoria si el torneo define categorías.
  IF array_length(v_torneo.categorias, 1) IS NOT NULL
     AND (NEW.categoria IS NULL OR NOT (NEW.categoria = ANY (v_torneo.categorias))) THEN
    RAISE EXCEPTION 'Elegí una de las categorías del torneo (%).',
      array_to_string(v_torneo.categorias, ', ');
  END IF;

  -- 1) Jugador de ficha ya inscripto en cualquier slot.
  IF NEW.jugador_id IS NOT NULL OR NEW.jugador2_id IS NOT NULL THEN
    SELECT * INTO v_otra FROM torneo_inscriptos
    WHERE torneo_id = NEW.torneo_id
      AND estado = 'inscripto'
      AND id IS DISTINCT FROM NEW.id
      AND (
        (NEW.jugador_id IS NOT NULL
          AND (jugador_id = NEW.jugador_id OR jugador2_id = NEW.jugador_id))
        OR
        (NEW.jugador2_id IS NOT NULL
          AND (jugador_id = NEW.jugador2_id OR jugador2_id = NEW.jugador2_id))
      )
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Ese jugador ya está inscripto en este torneo (%).', v_otra.nombre;
    END IF;
  END IF;

  -- Mismo jugador dos veces dentro de la misma inscripción.
  IF NEW.jugador_id IS NOT NULL AND NEW.jugador_id = NEW.jugador2_id THEN
    RAISE EXCEPTION 'La pareja no puede tener dos veces al mismo jugador.';
  END IF;

  -- 2) Misma pareja (en cualquier orden).
  IF NEW.jugador_id IS NOT NULL AND NEW.jugador2_id IS NOT NULL THEN
    PERFORM 1 FROM torneo_inscriptos
    WHERE torneo_id = NEW.torneo_id
      AND estado = 'inscripto'
      AND id IS DISTINCT FROM NEW.id
      AND (
        (jugador_id = NEW.jugador_id AND jugador2_id = NEW.jugador2_id)
        OR (jugador_id = NEW.jugador2_id AND jugador2_id = NEW.jugador_id)
      )
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'Esa pareja ya está inscripta en este torneo.';
    END IF;
  END IF;

  -- 3) Nombre libre repetido (case/espacios-insensible, incluye 2º nombre).
  v_key := lower(trim(COALESCE(NEW.nombre,''))) || '|' ||
           lower(trim(COALESCE(NEW.nombre2,'')));
  PERFORM 1 FROM torneo_inscriptos
  WHERE torneo_id = NEW.torneo_id
    AND estado = 'inscripto'
    AND id IS DISTINCT FROM NEW.id
    AND lower(trim(COALESCE(nombre,''))) || '|' ||
        lower(trim(COALESCE(nombre2,''))) = v_key
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Ya existe una inscripción con ese nombre en este torneo.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_torneo_insc_validar ON public.torneo_inscriptos;
CREATE TRIGGER trg_torneo_insc_validar
  BEFORE INSERT OR UPDATE ON public.torneo_inscriptos
  FOR EACH ROW EXECUTE FUNCTION public.fn_torneo_insc_validar();

-- Alta de inscripción con snapshot desde la ficha. La categoría por
-- defecto de una pareja es la PEOR de los dos (convención de pádel:
-- la pareja juega en la categoría más baja de sus integrantes).
CREATE OR REPLACE FUNCTION public.fn_torneo_inscribir(
  p_torneo_id BIGINT,
  p_jugador_id BIGINT DEFAULT NULL,
  p_jugador2_id BIGINT DEFAULT NULL,
  p_nombre TEXT DEFAULT NULL,
  p_nombre2 TEXT DEFAULT NULL,
  p_telefono TEXT DEFAULT NULL,
  p_categoria TEXT DEFAULT NULL
) RETURNS public.torneo_inscriptos
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_torneo public.torneos;
  v_j1 public.jugadores;
  v_j2 public.jugadores;
  v_nombre TEXT;
  v_nombre2 TEXT;
  v_categoria TEXT;
  v_telefono TEXT;
  v_row public.torneo_inscriptos;
BEGIN
  v_club_id := fn_torneo_guardar();

  SELECT * INTO v_torneo FROM torneos
  WHERE id = p_torneo_id AND club_id = v_club_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El torneo no existe.';
  END IF;
  IF v_torneo.estado NOT IN ('borrador','inscripciones') THEN
    RAISE EXCEPTION 'El torneo no admite más inscripciones en estado %.',
      v_torneo.estado;
  END IF;

  IF p_jugador_id IS NOT NULL AND p_jugador_id = p_jugador2_id THEN
    RAISE EXCEPTION 'La pareja no puede tener dos veces al mismo jugador.';
  END IF;

  IF p_jugador_id IS NOT NULL THEN
    SELECT * INTO v_j1 FROM jugadores
    WHERE id = p_jugador_id AND club_id = v_club_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El jugador no pertenece a este club.';
    END IF;
  END IF;
  IF p_jugador2_id IS NOT NULL THEN
    SELECT * INTO v_j2 FROM jugadores
    WHERE id = p_jugador2_id AND club_id = v_club_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'El segundo jugador no pertenece a este club.';
    END IF;
  END IF;

  v_nombre := COALESCE(v_j1.nombre, NULLIF(trim(p_nombre), ''));
  v_nombre2 := COALESCE(v_j2.nombre, NULLIF(trim(p_nombre2), ''));
  IF v_nombre IS NULL THEN
    RAISE EXCEPTION 'Indicá el nombre del jugador o de la pareja.';
  END IF;

  -- Categoría: explícita > peor de la ficha (pareja) / ficha (single) > NULL.
  IF NULLIF(trim(p_categoria), '') IS NOT NULL THEN
    v_categoria := trim(p_categoria);
  ELSIF v_j1.id IS NOT NULL AND v_j2.id IS NOT NULL THEN
    -- Peor categoría = mayor rank (primera=1 ... octava=8, NULL=99).
    v_categoria := CASE
      WHEN fn_torneo_categoria_rank(v_j1.categoria)
         >= fn_torneo_categoria_rank(v_j2.categoria)
      THEN v_j1.categoria ELSE v_j2.categoria END;
  ELSE
    v_categoria := v_j1.categoria;
  END IF;

  v_telefono := NULLIF(trim(COALESCE(p_telefono, '')), '');
  IF v_telefono IS NULL THEN
    v_telefono := v_j1.telefono;
  END IF;

  INSERT INTO torneo_inscriptos (
    torneo_id, club_id, jugador_id, jugador2_id,
    nombre, nombre2, telefono, categoria, estado
  ) VALUES (
    p_torneo_id, v_club_id, p_jugador_id, p_jugador2_id,
    v_nombre, v_nombre2, v_telefono, v_categoria, 'inscripto'
  ) RETURNING * INTO v_row;

  RETURN v_row;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_torneo_inscribir(BIGINT, BIGINT, BIGINT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- Resuelve el inscripto efectivo de un slot de torneo_partidos:
-- inscripto directo, o el ganador del partido feeder.
CREATE OR REPLACE FUNCTION public.fn_torneo_slot_inscripto(p_partido_id BIGINT, p_slot TEXT)
RETURNS BIGINT
LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT CASE WHEN p_slot = 'a' THEN
    COALESCE(
      p.inscripto_a_id,
      (SELECT ganador_inscripto_id FROM torneo_partidos WHERE id = p.partido_a_id))
  ELSE
    COALESCE(
      p.inscripto_b_id,
      (SELECT ganador_inscripto_id FROM torneo_partidos WHERE id = p.partido_b_id))
  END
  FROM torneo_partidos p
  WHERE p.id = p_partido_id;
$$;

-- ============================================================================
-- 4. BRACKET POR ELIMINACIÓN (helper interno)
-- ============================================================================

-- Crea la estructura de llaves para una lista ordenada de inscriptos
-- (mejor seed primero). La usan generar_cruces (torneo completo) y
-- generar_mata_mata (top 4 del round robin).
--
-- Algoritmo: size = próxima potencia de 2 ≥ n; byes = size - n se reparten
-- a los mejores seeds (su par es NULL → partido auto-cerrado "vs BYE").
-- Los cruces reales emparejan mejor-vs-peor del remanente. Las rondas
-- siguientes ordenan los ganadores en "serpiente" (outer-in) para que los
-- mejores caminos no se crucen hasta el final.
--
-- Feeders de cada ronda: dos arrays paralelos
--   v_pids[]  → id del partido que produce al ganador del slot
--   v_autos[] → inscripto que avanza sin jugar (bye), o NULL
CREATE OR REPLACE FUNCTION public.fn_torneo_crear_bracket(
  p_torneo_id BIGINT,
  p_club_id BIGINT,
  p_inscriptos BIGINT[],
  p_fase TEXT DEFAULT 'eliminacion',
  p_categoria TEXT DEFAULT 'general'
) RETURNS VOID
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_n INT;
  v_size INT;
  v_byes INT;
  v_pairs INT;
  v_ronda INT := 1;
  v_i INT;
  v_k INT;
  v_m INT;
  v_j INT;
  v_a BIGINT;
  v_b BIGINT;
  v_partido_id BIGINT;
  v_pids BIGINT[];
  v_autos BIGINT[];
  v_new_pids BIGINT[];
  v_order INT[];
  v_f_idx INT;
  v_slot_a_insc BIGINT;
  v_slot_b_insc BIGINT;
  v_slot_a_part BIGINT;
  v_slot_b_part BIGINT;
  v_es_final BOOLEAN;
BEGIN
  v_n := COALESCE(array_length(p_inscriptos, 1), 0);
  IF v_n < 2 THEN
    RAISE EXCEPTION 'Se necesitan al menos 2 inscriptos para generar cruces.';
  END IF;

  v_size := 1;
  WHILE v_size < v_n LOOP v_size := v_size * 2; END LOOP;
  v_byes := v_size - v_n;
  v_pairs := v_size / 2;

  -- ── Ronda 1: leaves ────────────────────────────────────────────────
  v_pids := ARRAY[]::BIGINT[];
  v_autos := ARRAY[]::BIGINT[];
  FOR v_k IN 0 .. v_pairs - 1 LOOP
    IF v_k < v_byes THEN
      v_a := p_inscriptos[v_k + 1];
      v_b := NULL;  -- bye
    ELSE
      v_i := v_k - v_byes;
      v_a := p_inscriptos[v_byes + v_i + 1];
      v_b := p_inscriptos[v_n - v_i];
    END IF;

    INSERT INTO torneo_partidos (
      torneo_id, club_id, fase, categoria, ronda, numero,
      inscripto_a_id, inscripto_b_id, estado, ganador_inscripto_id
    ) VALUES (
      p_torneo_id, p_club_id, p_fase, p_categoria, v_ronda, v_k + 1,
      v_a, v_b,
      CASE WHEN v_b IS NULL THEN 'jugado' ELSE 'pendiente' END,
      CASE WHEN v_b IS NULL THEN v_a ELSE NULL END
    ) RETURNING id INTO v_partido_id;

    v_pids := v_pids || v_partido_id;
    v_autos := v_autos || CASE WHEN v_b IS NULL THEN v_a ELSE NULL END;
  END LOOP;

  -- Caso n=2: el único partido de ronda 1 ya es la final.
  IF COALESCE(array_length(v_pids, 1), 0) = 1 THEN
    UPDATE torneo_partidos SET es_final = TRUE WHERE id = v_pids[1];
  END IF;

  -- ── Rondas siguientes: ganadores en orden serpiente ────────────────
  LOOP
    v_m := COALESCE(array_length(v_pids, 1), 0);
    EXIT WHEN v_m <= 1;

    v_ronda := v_ronda + 1;
    v_es_final := (v_m = 2);

    v_new_pids := ARRAY[]::BIGINT[];
    FOR v_k IN 0 .. (v_m / 2) - 1 LOOP
      -- Posiciones serpiente del par: left = orden[2k], right = orden[2k+1]
      -- orden[j] = j/2 si j par, m-1-j/2 si j impar (0-based).
      v_slot_a_insc := NULL; v_slot_b_insc := NULL;
      v_slot_a_part := NULL; v_slot_b_part := NULL;

      FOR v_j IN 1 .. 2 LOOP
        IF (2 * v_k + v_j - 1) % 2 = 0 THEN
          v_f_idx := (2 * v_k + v_j - 1) / 2 + 1;
        ELSE
          v_f_idx := v_m - (2 * v_k + v_j - 1) / 2;
        END IF;
        -- v_f_idx es 1-based dentro de v_pids
        IF v_j = 1 THEN
          IF v_autos IS NOT NULL AND v_autos[v_f_idx] IS NOT NULL THEN
            v_slot_a_insc := v_autos[v_f_idx];
          ELSE
            v_slot_a_part := v_pids[v_f_idx];
          END IF;
        ELSE
          IF v_autos IS NOT NULL AND v_autos[v_f_idx] IS NOT NULL THEN
            v_slot_b_insc := v_autos[v_f_idx];
          ELSE
            v_slot_b_part := v_pids[v_f_idx];
          END IF;
        END IF;
      END LOOP;

      INSERT INTO torneo_partidos (
        torneo_id, club_id, fase, categoria, ronda, numero, es_final,
        inscripto_a_id, inscripto_b_id, partido_a_id, partido_b_id
      ) VALUES (
        p_torneo_id, p_club_id, p_fase, p_categoria, v_ronda, v_k + 1, v_es_final,
        v_slot_a_insc, v_slot_b_insc, v_slot_a_part, v_slot_b_part
      ) RETURNING id INTO v_partido_id;

      v_new_pids := v_new_pids || v_partido_id;
    END LOOP;

    v_pids := v_new_pids;
    v_autos := NULL;  -- desde ronda 2 todos los feeders son partidos pendientes
  END LOOP;
END;
$$;

COMMENT ON FUNCTION public.fn_torneo_crear_bracket(BIGINT, BIGINT, BIGINT[], TEXT, TEXT) IS
  '0218: genera llaves por eliminación con byes y sembrado serpiente. '
  'Usada por fn_torneo_generar_cruces y fn_torneo_generar_mata_mata.';

-- ============================================================================
-- 5. GENERAR CRUCES (punto de entrada del torneo completo)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_torneo_generar_cruces(p_torneo_id BIGINT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_torneo public.torneos;
  v_cat TEXT;
  v_cats TEXT[];
  v_ids BIGINT[];
  v_jugados INT;
  v_activos INT;
BEGIN
  v_club_id := fn_torneo_guardar();

  SELECT * INTO v_torneo FROM torneos
  WHERE id = p_torneo_id AND club_id = v_club_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El torneo no existe.';
  END IF;
  IF v_torneo.estado IN ('finalizado','cancelado') THEN
    RAISE EXCEPTION 'El torneo está % y no admite regenerar cruces.', v_torneo.estado;
  END IF;

  -- No regenerar si ya hay partidos jugados.
  SELECT COUNT(*) INTO v_jugados FROM torneo_partidos
  WHERE torneo_id = p_torneo_id AND estado = 'jugado';
  IF v_jugados > 0 THEN
    RAISE EXCEPTION 'Ya hay partidos jugados: no se pueden regenerar los cruces.';
  END IF;

  SELECT COUNT(*) INTO v_activos FROM torneo_inscriptos
  WHERE torneo_id = p_torneo_id AND estado = 'inscripto';
  IF v_activos < 2 THEN
    RAISE EXCEPTION 'Se necesitan al menos 2 inscriptos activos.';
  END IF;

  DELETE FROM torneo_partidos WHERE torneo_id = p_torneo_id;

  -- Un cuadro por categoría. Si el torneo no define categorías, un solo
  -- cuadro 'general' con todos los inscriptos (ordenados por su categoría
  -- de ficha para el seeding).
  IF array_length(v_torneo.categorias, 1) IS NULL THEN
    v_cats := ARRAY['general'];
  ELSE
    v_cats := v_torneo.categorias;
  END IF;

  FOREACH v_cat IN ARRAY v_cats LOOP
    SELECT array_agg(i.id ORDER BY fn_torneo_categoria_rank(i.categoria), i.id)
      INTO v_ids
    FROM torneo_inscriptos i
    WHERE i.torneo_id = p_torneo_id
      AND i.estado = 'inscripto'
      AND (v_cat = 'general' OR i.categoria = v_cat);

    -- Categorías con 0/1 inscriptos no generan cruces (el de a uno
    -- queda como campeón por bye, sin partido que mostrar).
    IF v_ids IS NULL OR array_length(v_ids, 1) < 2 THEN
      CONTINUE;
    END IF;

    IF v_torneo.formato IN ('round_robin','round_robin_mata_mata') THEN
      -- Todos contra todos dentro de la categoría.
      INSERT INTO torneo_partidos (
        torneo_id, club_id, fase, categoria, ronda, numero,
        inscripto_a_id, inscripto_b_id
      )
      SELECT p_torneo_id, v_club_id, 'grupo', v_cat, 1,
             ROW_NUMBER() OVER (),
             v_ids[i], v_ids[j]
      FROM generate_series(1, array_length(v_ids,1) - 1) i
      JOIN generate_series(i + 1, array_length(v_ids,1)) j ON TRUE;
    ELSE
      PERFORM fn_torneo_crear_bracket(p_torneo_id, v_club_id, v_ids,
                                      'eliminacion', v_cat);
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM torneo_partidos WHERE torneo_id = p_torneo_id) THEN
    RAISE EXCEPTION 'Ninguna categoría tiene al menos 2 inscriptos para generar cruces.';
  END IF;

  UPDATE torneos
  SET estado = CASE WHEN estado IN ('borrador','inscripciones')
                    THEN 'cruces_listos' ELSE estado END,
      updated_at = now()
  WHERE id = p_torneo_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_torneo_generar_cruces(BIGINT) TO authenticated;

-- ============================================================================
-- 6. MATA-MATA post round robin (top 4)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_torneo_generar_mata_mata(p_torneo_id BIGINT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_torneo public.torneos;
  v_cat TEXT;
  v_ids BIGINT[];
  v_pendientes INT;
  v_generadas INT := 0;
BEGIN
  v_club_id := fn_torneo_guardar();

  SELECT * INTO v_torneo FROM torneos
  WHERE id = p_torneo_id AND club_id = v_club_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El torneo no existe.';
  END IF;
  IF v_torneo.formato <> 'round_robin_mata_mata' THEN
    RAISE EXCEPTION 'Este torneo no es round robin + mata-mata.';
  END IF;

  -- Ya generado el mata-mata → error.
  IF EXISTS (SELECT 1 FROM torneo_partidos
             WHERE torneo_id = p_torneo_id AND fase = 'eliminacion') THEN
    RAISE EXCEPTION 'El mata-mata ya fue generado.';
  END IF;

  -- Un mata-mata por categoría con partidos de grupo.
  FOR v_cat IN
    SELECT DISTINCT categoria FROM torneo_partidos
    WHERE torneo_id = p_torneo_id AND fase = 'grupo'
    ORDER BY categoria
  LOOP
    SELECT COUNT(*) INTO v_pendientes FROM torneo_partidos
    WHERE torneo_id = p_torneo_id AND fase = 'grupo'
      AND categoria = v_cat AND estado <> 'jugado';
    IF v_pendientes > 0 THEN
      RAISE EXCEPTION 'La categoría % tiene % partidos de grupo sin resultado.',
        v_cat, v_pendientes;
    END IF;

    -- Standings de la categoría: wins DESC, diferencia de sets DESC.
    -- Top 4 ordenado (row_number) → el bracket recibe mejor seed primero.
    SELECT array_agg(t.inscripto_id ORDER BY t.ord) INTO v_ids
    FROM (
      SELECT t2.inscripto_id,
             ROW_NUMBER() OVER (ORDER BY t2.wins DESC, t2.sets_diff DESC, t2.inscripto_id) AS ord
      FROM (
        SELECT st.inscripto_id, st.wins, st.sets_diff
        FROM (
          SELECT x.inscripto_id,
                 COUNT(*) FILTER (WHERE x.ganado) AS wins,
                 COALESCE(SUM(x.sets_diff), 0) AS sets_diff
          FROM (
            SELECT p.inscripto_a_id AS inscripto_id,
                   (p.ganador_inscripto_id = p.inscripto_a_id) AS ganado,
                   (SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(p.sets,'[]'::jsonb)) s
                     WHERE (s->>'a')::int > (s->>'b')::int)
                 - (SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(p.sets,'[]'::jsonb)) s
                     WHERE (s->>'b')::int > (s->>'a')::int) AS sets_diff
            FROM torneo_partidos p
            WHERE p.torneo_id = p_torneo_id AND p.fase = 'grupo'
              AND p.categoria = v_cat
              AND p.inscripto_a_id IS NOT NULL
            UNION ALL
            SELECT p.inscripto_b_id,
                   (p.ganador_inscripto_id = p.inscripto_b_id),
                   -((SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(p.sets,'[]'::jsonb)) s
                       WHERE (s->>'a')::int > (s->>'b')::int)
                     - (SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(p.sets,'[]'::jsonb)) s
                       WHERE (s->>'b')::int > (s->>'a')::int))
            FROM torneo_partidos p
            WHERE p.torneo_id = p_torneo_id AND p.fase = 'grupo'
              AND p.categoria = v_cat
              AND p.inscripto_b_id IS NOT NULL
          ) x
          GROUP BY x.inscripto_id
        ) st
        ORDER BY st.wins DESC, st.sets_diff DESC, st.inscripto_id
        LIMIT 4
      ) t2
    ) t;

    -- Categorías con menos de 2 clasificados no generan mata-mata.
    IF v_ids IS NULL OR array_length(v_ids,1) < 2 THEN
      CONTINUE;
    END IF;

    PERFORM fn_torneo_crear_bracket(p_torneo_id, v_club_id, v_ids,
                                    'eliminacion', v_cat);
    v_generadas := v_generadas + 1;
  END LOOP;

  IF v_generadas = 0 THEN
    RAISE EXCEPTION 'Ninguna categoría tiene suficientes resultados para el mata-mata.';
  END IF;

  UPDATE torneos SET estado = 'en_curso', updated_at = now()
  WHERE id = p_torneo_id AND estado = 'cruces_listos';
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_torneo_generar_mata_mata(BIGINT) TO authenticated;

-- ============================================================================
-- 7. PROGRAMAR / DESPROGRAMAR PARTIDO (anti-solape)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_torneo_programar_partido(
  p_partido_id BIGINT,
  p_cancha_id BIGINT DEFAULT NULL,
  p_fecha DATE DEFAULT NULL,
  p_hora_inicio TIME DEFAULT NULL,
  p_hora_fin TIME DEFAULT NULL
) RETURNS public.torneo_partidos
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_partido public.torneo_partidos;
  v_conflicto TEXT;
BEGIN
  v_club_id := fn_torneo_guardar();

  SELECT * INTO v_partido FROM torneo_partidos
  WHERE id = p_partido_id AND club_id = v_club_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El partido no existe.';
  END IF;
  IF v_partido.estado = 'jugado' THEN
    RAISE EXCEPTION 'El partido ya tiene resultado cargado.';
  END IF;

  -- p_cancha_id NULL → desprogramar (limpiar horario/cancha).
  IF p_cancha_id IS NULL THEN
    UPDATE torneo_partidos
    SET cancha_id = NULL, fecha = NULL, hora_inicio = NULL,
        hora_fin = NULL, duracion_min = NULL
    WHERE id = p_partido_id
    RETURNING * INTO v_partido;
    RETURN v_partido;
  END IF;

  IF p_fecha IS NULL OR p_hora_inicio IS NULL OR p_hora_fin IS NULL THEN
    RAISE EXCEPTION 'Para programar indicá cancha, fecha y horario completo.';
  END IF;
  IF p_hora_fin <= p_hora_inicio THEN
    RAISE EXCEPTION 'La hora de fin debe ser posterior a la de inicio.';
  END IF;

  -- Cancha del club y activa.
  IF NOT EXISTS (SELECT 1 FROM canchas
                 WHERE id = p_cancha_id AND club_id = v_club_id AND activa = TRUE) THEN
    RAISE EXCEPTION 'La cancha no existe o está inactiva.';
  END IF;

  -- Solape contra reservas sueltas/fijas.
  SELECT 'reserva ' || r.id INTO v_conflicto
  FROM reservas r
  WHERE r.club_id = v_club_id
    AND r.cancha_id = p_cancha_id
    AND r.fecha = p_fecha
    AND r.estado != 'cancelada'
    AND r.hora_inicio < p_hora_fin
    AND r.hora_fin > p_hora_inicio
  LIMIT 1;

  IF v_conflicto IS NULL THEN
    SELECT 'partido torneo ' || tp.id INTO v_conflicto
    FROM torneo_partidos tp
    WHERE tp.club_id = v_club_id
      AND tp.id <> p_partido_id
      AND tp.cancha_id = p_cancha_id
      AND tp.fecha = p_fecha
      AND tp.hora_inicio < p_hora_fin
      AND tp.hora_fin > p_hora_inicio
    LIMIT 1;
  END IF;

  IF v_conflicto IS NOT NULL THEN
    RAISE EXCEPTION 'Ese horario ya está ocupado en esa cancha (%).', v_conflicto;
  END IF;

  UPDATE torneo_partidos
  SET cancha_id = p_cancha_id,
      fecha = p_fecha,
      hora_inicio = p_hora_inicio,
      hora_fin = p_hora_fin,
      duracion_min = EXTRACT(EPOCH FROM (p_hora_fin - p_hora_inicio))::INT / 60
  WHERE id = p_partido_id
  RETURNING * INTO v_partido;

  -- El torneo pasa a en_curso al programar el primer partido.
  UPDATE torneos SET estado = 'en_curso', updated_at = now()
  WHERE id = v_partido.torneo_id AND estado = 'cruces_listos';

  RETURN v_partido;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_torneo_programar_partido(BIGINT, BIGINT, DATE, TIME, TIME) TO authenticated;

-- ============================================================================
-- 8. CARGAR RESULTADO + PROPAGAR GANADOR
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_torneo_cargar_resultado(
  p_partido_id BIGINT,
  p_sets JSONB DEFAULT NULL,
  p_ganador_inscripto_id BIGINT DEFAULT NULL,
  p_walkover BOOLEAN DEFAULT FALSE
) RETURNS public.torneo_partidos
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_club_id BIGINT;
  v_partido public.torneo_partidos;
  v_insc_a BIGINT;
  v_insc_b BIGINT;
  v_ganador BIGINT;
  v_sets JSONB;
  v_derive_ganador BIGINT;
  v_set_count INT;
BEGIN
  v_club_id := fn_torneo_guardar();

  SELECT * INTO v_partido FROM torneo_partidos
  WHERE id = p_partido_id AND club_id = v_club_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El partido no existe.';
  END IF;
  IF v_partido.estado = 'jugado' THEN
    RAISE EXCEPTION 'El partido ya tiene resultado cargado.';
  END IF;

  -- Torneo no puede estar finalizado/cancelado.
  IF EXISTS (SELECT 1 FROM torneos
             WHERE id = v_partido.torneo_id
               AND estado IN ('finalizado','cancelado')) THEN
    RAISE EXCEPTION 'El torneo ya está cerrado.';
  END IF;

  v_insc_a := fn_torneo_slot_inscripto(p_partido_id, 'a');
  v_insc_b := fn_torneo_slot_inscripto(p_partido_id, 'b');

  IF p_walkover THEN
    IF p_ganador_inscripto_id IS NULL THEN
      RAISE EXCEPTION 'En un walkover indicá qué inscripto gana.';
    END IF;
    v_ganador := p_ganador_inscripto_id;
    v_sets := NULL;
  ELSE
    v_sets := p_sets;

    IF v_sets IS NOT NULL THEN
      IF jsonb_typeof(v_sets) <> 'array' THEN
        RAISE EXCEPTION 'Los sets deben ser un array JSON.';
      END IF;
      SELECT COUNT(*) INTO v_set_count FROM jsonb_array_elements(v_sets);
      IF v_set_count = 0 OR v_set_count > 5 THEN
        RAISE EXCEPTION 'Cargá entre 1 y 5 sets.';
      END IF;
      -- validar forma {"a":int,"b":int}
      IF EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_sets) s
        WHERE jsonb_typeof(s) <> 'object'
           OR (s->>'a') IS NULL OR (s->>'b') IS NULL
           OR (s->>'a') !~ '^\d+$' OR (s->>'b') !~ '^\d+$'
      ) THEN
        RAISE EXCEPTION 'Cada set debe tener games "a" y "b" numéricos.';
      END IF;

      IF p_ganador_inscripto_id IS NULL THEN
        SELECT CASE
          WHEN wins_a > wins_b THEN v_insc_a
          WHEN wins_b > wins_a THEN v_insc_b
          ELSE NULL
        END INTO v_derive_ganador
        FROM (
          SELECT
            COUNT(*) FILTER (WHERE (s->>'a')::int > (s->>'b')::int) AS wins_a,
            COUNT(*) FILTER (WHERE (s->>'b')::int > (s->>'a')::int) AS wins_b
          FROM jsonb_array_elements(v_sets) s
        ) t;
        v_ganador := v_derive_ganador;
      ELSE
        v_ganador := p_ganador_inscripto_id;
      END IF;
    ELSE
      v_ganador := p_ganador_inscripto_id;
    END IF;
  END IF;

  -- Validaciones de ganador.
  IF v_ganador IS NULL THEN
    RAISE EXCEPTION 'Indicá el ganador o cargá los sets del partido.';
  END IF;
  IF v_insc_a IS NULL AND v_insc_b IS NULL THEN
    RAISE EXCEPTION 'El cruce todavía no tiene participantes definidos.';
  END IF;
  -- El ganador tiene que ser uno de los dos slots (NULL = por definir,
  -- nunca matchea). IS DISTINCT FROM maneja los NULL sin trampas.
  IF v_ganador IS DISTINCT FROM v_insc_a
     AND v_ganador IS DISTINCT FROM v_insc_b THEN
    RAISE EXCEPTION 'El ganador debe ser uno de los dos participantes del cruce.';
  END IF;
  -- El ganador tiene que ser inscripto de este torneo.
  IF NOT EXISTS (SELECT 1 FROM torneo_inscriptos
                 WHERE id = v_ganador AND torneo_id = v_partido.torneo_id) THEN
    RAISE EXCEPTION 'El ganador no pertenece a este torneo.';
  END IF;

  UPDATE torneo_partidos
  SET estado = 'jugado',
      sets = v_sets,
      ganador_inscripto_id = v_ganador
  WHERE id = p_partido_id
  RETURNING * INTO v_partido;

  -- Propagar ganador a los cruces que se alimentan de este partido.
  UPDATE torneo_partidos
  SET inscripto_a_id = v_ganador, partido_a_id = NULL
  WHERE partido_a_id = p_partido_id;
  UPDATE torneo_partidos
  SET inscripto_b_id = v_ganador, partido_b_id = NULL
  WHERE partido_b_id = p_partido_id;

  -- Si era una final y no quedan otras finales pendientes (una por
  -- categoría en torneos multi-categoría) → torneo finalizado.
  IF v_partido.es_final
     AND NOT EXISTS (
       SELECT 1 FROM torneo_partidos
       WHERE torneo_id = v_partido.torneo_id
         AND es_final AND estado = 'pendiente'
     ) THEN
    UPDATE torneos SET estado = 'finalizado', updated_at = now()
    WHERE id = v_partido.torneo_id;
  END IF;

  RETURN v_partido;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_torneo_cargar_resultado(BIGINT, JSONB, BIGINT, BOOLEAN) TO authenticated;

-- ============================================================================
-- 9. VISTA PÚBLICA (sin login) — /torneo/:token
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_torneo_publico(p_token TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_torneo public.torneos;
  v_result JSONB;
BEGIN
  SELECT * INTO v_torneo FROM torneos WHERE token_publico = p_token;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_result := jsonb_build_object(
    'torneo', jsonb_build_object(
      'id', v_torneo.id,
      'nombre', v_torneo.nombre,
      'descripcion', v_torneo.descripcion,
      'formato', v_torneo.formato,
      'estado', v_torneo.estado,
      'modo_parejas', v_torneo.modo_parejas,
      'categorias', v_torneo.categorias,
      'fecha_inicio', v_torneo.fecha_inicio,
      'fecha_fin', v_torneo.fecha_fin,
      'premio_texto', v_torneo.premio_texto,
      'club', (SELECT jsonb_build_object(
                 'id', c.id, 'nombre', c.nombre,
                 'logo_path', c.logo_path,
                 'direccion', c.direccion,
                 'ciudad', c.ciudad,
                 'provincia', c.provincia,
                 'color_primario_hsl', c.color_primario_hsl)
               FROM clubes c WHERE c.id = v_torneo.club_id)
    ),
    'inscriptos', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', i.id, 'nombre', i.nombre, 'nombre2', i.nombre2,
        'categoria', i.categoria
      ) ORDER BY i.id), '[]'::jsonb)
      FROM torneo_inscriptos i
      WHERE i.torneo_id = v_torneo.id AND i.estado = 'inscripto'
    ),
    'partidos', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', p.id,
        'fase', p.fase,
        'categoria', p.categoria,
        'ronda', p.ronda,
        'numero', p.numero,
        'es_final', p.es_final,
        'fecha', p.fecha,
        'hora_inicio', p.hora_inicio,
        'hora_fin', p.hora_fin,
        'cancha', (SELECT c.nombre FROM canchas c WHERE c.id = p.cancha_id),
        'estado', p.estado,
        'a', (SELECT i.nombre FROM torneo_inscriptos i
              WHERE i.id = fn_torneo_slot_inscripto(p.id, 'a')),
        'b', (SELECT i.nombre FROM torneo_inscriptos i
              WHERE i.id = fn_torneo_slot_inscripto(p.id, 'b')),
        'a_id', fn_torneo_slot_inscripto(p.id, 'a'),
        'b_id', fn_torneo_slot_inscripto(p.id, 'b'),
        'sets', p.sets,
        'ganador_id', p.ganador_inscripto_id,
        'ganador_side', CASE
          WHEN p.ganador_inscripto_id IS NULL THEN NULL
          WHEN p.ganador_inscripto_id = fn_torneo_slot_inscripto(p.id,'a') THEN 'a'
          WHEN p.ganador_inscripto_id = fn_torneo_slot_inscripto(p.id,'b') THEN 'b'
          ELSE NULL END
      ) ORDER BY p.fase DESC, p.ronda, p.numero), '[]'::jsonb)
      FROM torneo_partidos p
      WHERE p.torneo_id = v_torneo.id
    ),
    'posiciones', (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'inscripto_id', st.inscripto_id,
        'categoria', st.categoria,
        'nombre', i.nombre,
        'partidos', st.jugados,
        'ganados', st.wins,
        'sets_ganados', st.sets_g,
        'sets_perdidos', st.sets_p
      ) ORDER BY fn_torneo_categoria_rank(st.categoria),
                st.wins DESC, (st.sets_g - st.sets_p) DESC, st.inscripto_id), '[]'::jsonb)
      FROM (
        SELECT x.inscripto_id, x.categoria,
               COUNT(*) AS jugados,
               COUNT(*) FILTER (WHERE x.ganado) AS wins,
               COALESCE(SUM(x.sets_g),0) AS sets_g,
               COALESCE(SUM(x.sets_p),0) AS sets_p
        FROM (
          SELECT p.inscripto_a_id AS inscripto_id, p.categoria,
                 (p.ganador_inscripto_id = p.inscripto_a_id) AS ganado,
                 (SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(p.sets,'[]'::jsonb)) s
                   WHERE (s->>'a')::int > (s->>'b')::int) AS sets_g,
                 (SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(p.sets,'[]'::jsonb)) s
                   WHERE (s->>'b')::int > (s->>'a')::int) AS sets_p
          FROM torneo_partidos p
          WHERE p.torneo_id = v_torneo.id AND p.fase = 'grupo'
            AND p.inscripto_a_id IS NOT NULL
          UNION ALL
          SELECT p.inscripto_b_id, p.categoria,
                 (p.ganador_inscripto_id = p.inscripto_b_id),
                 (SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(p.sets,'[]'::jsonb)) s
                   WHERE (s->>'b')::int > (s->>'a')::int),
                 (SELECT COUNT(*) FROM jsonb_array_elements(COALESCE(p.sets,'[]'::jsonb)) s
                   WHERE (s->>'a')::int > (s->>'b')::int)
          FROM torneo_partidos p
          WHERE p.torneo_id = v_torneo.id AND p.fase = 'grupo'
            AND p.inscripto_b_id IS NOT NULL
        ) x
        GROUP BY x.inscripto_id, x.categoria
      ) st
      JOIN torneo_inscriptos i ON i.id = st.inscripto_id
      WHERE v_torneo.formato IN ('round_robin','round_robin_mata_mata')
    )
  );

  RETURN v_result;
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_torneo_publico(TEXT) TO anon, authenticated;

COMMIT;
