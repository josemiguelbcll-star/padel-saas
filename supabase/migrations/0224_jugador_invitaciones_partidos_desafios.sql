-- ============================================================================
-- 0224_jugador_invitaciones_partidos_desafios.sql
--
-- Arregla las funciones sociales de la app del jugador y agrega lo que
-- necesitan las pantallas nuevas. Convive con la app ya publicada.
-- NO toca reparto, cobros, caja, tarifas ni las pantallas del club.
--
--  1) Avisos: los crea la base, uno por hecho, y cada jugador ve los suyos.
--  2) Amigos: nadie se acepta a sí mismo.
--  3) Partidos abiertos: aprueba la otra parte, se respetan los lugares, se
--     puede reinvitar y la hora se compara en hora de Argentina.
--  4) Invitaciones a una reserva: reinvitar, cancelar, tope por deporte y link.
--  5) El invitado ve el turno en "Mis partidos".
--  6) Desafíos: columnas inexistentes; al aceptar se reserva con las mismas
--     reglas que cualquier reserva de la app.
--  7) Resultado propio de cada partido jugado.
--
-- Datos existentes que cambia: completa fecha/hora/club de los partidos
-- abiertos publicados desde una reserva (hoy no los ve nadie). Nada más.
-- ============================================================================

BEGIN;

-- ── 0. Ayudas internas ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_ahora_ar()
RETURNS TIMESTAMP LANGUAGE sql STABLE SET search_path = public
AS $$ SELECT (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires') $$;

CREATE OR REPLACE FUNCTION public.fn_cupo_jugadores(p_deporte TEXT)
RETURNS INTEGER LANGUAGE sql IMMUTABLE
AS $$
  -- NULL = sin tope (fútbol, básquet, otros). Sin deporte cargado = pádel.
  SELECT CASE WHEN COALESCE(p_deporte, 'padel')
    IN ('padel', 'tenis', 'pickleball', 'squash') THEN 4 END
$$;

CREATE OR REPLACE FUNCTION public.fn_avisar_jugador(
  p_jugador_app_id UUID, p_tipo TEXT, p_titulo TEXT, p_mensaje TEXT,
  p_metadata JSONB, p_link TEXT
) RETURNS VOID LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  INSERT INTO notificaciones (jugador_app_id, titulo, mensaje, leido, tipo, metadata, link)
  SELECT p_jugador_app_id, p_titulo, p_mensaje, FALSE, p_tipo, p_metadata, p_link
  WHERE p_jugador_app_id IS NOT NULL
$$;
REVOKE ALL ON FUNCTION public.fn_avisar_jugador(UUID, TEXT, TEXT, TEXT, JSONB, TEXT)
  FROM PUBLIC, anon, authenticated;

-- ── 1. Avisos ───────────────────────────────────────────────────────────────
-- La app publicada inserta avisos ella misma. Como ahora los crea la base, los
-- que llegan del cliente se descartan sin error (la push se sigue mandando).
-- Excepción: novedades de un club, que las publica su personal.
CREATE OR REPLACE FUNCTION public.fn_filtrar_aviso_cliente()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN RETURN NEW; END IF;
  IF NEW.tipo = 'noticia_club' AND current_club_id() IS NOT NULL
     AND NEW.metadata->>'club_id' = current_club_id()::TEXT THEN
    RETURN NEW;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_filtrar_aviso_cliente ON public.notificaciones;
CREATE TRIGGER trg_filtrar_aviso_cliente BEFORE INSERT ON public.notificaciones
  FOR EACH ROW EXECUTE FUNCTION public.fn_filtrar_aviso_cliente();

DROP POLICY IF EXISTS notificaciones_all_auth ON public.notificaciones;
DROP POLICY IF EXISTS notificaciones_delete_own ON public.notificaciones;
CREATE POLICY notificaciones_delete_own ON public.notificaciones
  FOR DELETE TO authenticated USING (jugador_app_id = current_jugador_app_id());
DROP POLICY IF EXISTS notificaciones_insert_club ON public.notificaciones;
CREATE POLICY notificaciones_insert_club ON public.notificaciones
  FOR INSERT TO authenticated
  WITH CHECK (
    tipo = 'noticia_club' AND current_club_id() IS NOT NULL
    AND metadata->>'club_id' = current_club_id()::TEXT
  );

-- ── 2. Perfil y amigos ──────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_proteger_puntaje_jugador()
RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public
AS $$
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.rating := 1400; NEW.partidos_jugados := 0; NEW.partidos_ganados := 0;
  ELSE
    NEW.rating := OLD.rating;
    NEW.partidos_jugados := OLD.partidos_jugados;
    NEW.partidos_ganados := OLD.partidos_ganados;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_proteger_puntaje_jugador ON public.jugadores_app;
CREATE TRIGGER trg_proteger_puntaje_jugador BEFORE INSERT OR UPDATE ON public.jugadores_app
  FOR EACH ROW EXECUTE FUNCTION public.fn_proteger_puntaje_jugador();

CREATE OR REPLACE FUNCTION public.fn_validar_amistad()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo UUID;
  v_a UUID;
  v_b UUID;
  v_existente jugador_amigos%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  v_yo := current_jugador_app_id();
  IF v_yo IS NULL OR v_yo NOT IN (NEW.jugador_app_id_1, NEW.jugador_app_id_2) THEN
    RAISE EXCEPTION 'Solo podés gestionar tus propias amistades.';
  END IF;

  IF TG_OP = 'INSERT' THEN
    v_a := LEAST(NEW.jugador_app_id_1, NEW.jugador_app_id_2);
    v_b := GREATEST(NEW.jugador_app_id_1, NEW.jugador_app_id_2);
    NEW.jugador_app_id_1 := v_a;
    NEW.jugador_app_id_2 := v_b;
    NEW.solicitante_id := v_yo;
    NEW.confirmado := FALSE;
    SELECT * INTO v_existente FROM jugador_amigos
    WHERE jugador_app_id_1 = v_a AND jugador_app_id_2 = v_b;
    IF FOUND AND NOT v_existente.confirmado AND v_existente.solicitante_id <> v_yo THEN
      -- Los dos se pidieron: ya son amigos.
      UPDATE jugador_amigos SET confirmado = TRUE
      WHERE jugador_app_id_1 = v_a AND jugador_app_id_2 = v_b;
      RETURN NULL;
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.jugador_app_id_1, NEW.jugador_app_id_2, NEW.solicitante_id)
     IS DISTINCT FROM (OLD.jugador_app_id_1, OLD.jugador_app_id_2, OLD.solicitante_id) THEN
    RAISE EXCEPTION 'No se puede cambiar quiénes forman la amistad.';
  END IF;
  IF NEW.confirmado AND NOT OLD.confirmado AND OLD.solicitante_id = v_yo THEN
    RAISE EXCEPTION 'La solicitud la tiene que aceptar la otra persona.';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_validar_amistad ON public.jugador_amigos;
CREATE TRIGGER trg_validar_amistad BEFORE INSERT OR UPDATE ON public.jugador_amigos
  FOR EACH ROW EXECUTE FUNCTION public.fn_validar_amistad();

CREATE OR REPLACE FUNCTION public.fn_avisar_amistad()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_otro UUID;
BEGIN
  IF NEW.solicitante_id IS NULL THEN RETURN NULL; END IF;
  v_otro := CASE WHEN NEW.solicitante_id = NEW.jugador_app_id_1
    THEN NEW.jugador_app_id_2 ELSE NEW.jugador_app_id_1 END;
  IF TG_OP = 'INSERT' AND NOT NEW.confirmado THEN
    PERFORM fn_avisar_jugador(v_otro, 'solicitud_amigo', 'Nueva solicitud de amistad',
      (SELECT nombre_display FROM jugadores_app WHERE id = NEW.solicitante_id) || ' quiere ser tu amigo.',
      jsonb_build_object('jugador_app_id', NEW.solicitante_id), '/player/avisos');
  ELSIF TG_OP = 'UPDATE' AND NEW.confirmado AND NOT OLD.confirmado THEN
    PERFORM fn_avisar_jugador(NEW.solicitante_id, 'amistad_aceptada', 'Ya son amigos',
      (SELECT nombre_display FROM jugadores_app WHERE id = v_otro) || ' aceptó tu solicitud.',
      jsonb_build_object('jugador_app_id', v_otro), '/player/perfil');
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_avisar_amistad ON public.jugador_amigos;
CREATE TRIGGER trg_avisar_amistad AFTER INSERT OR UPDATE ON public.jugador_amigos
  FOR EACH ROW EXECUTE FUNCTION public.fn_avisar_amistad();

-- ── 3. Sumar a un jugador a una reserva ─────────────────────────────────────
-- Único lugar que lo hace: invitación, link, partido abierto y desafío.
-- Agrega a la persona al turno igual que hasta ahora; no reparte ni cobra.
CREATE OR REPLACE FUNCTION public.fn_jugador_del_club(p_club_id BIGINT, p_jugador_app_id UUID)
RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_app jugadores_app%ROWTYPE;
  v_email TEXT;
  v_id BIGINT;
BEGIN
  SELECT * INTO v_app FROM jugadores_app WHERE id = p_jugador_app_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Perfil de jugador no encontrado.'; END IF;
  SELECT email INTO v_email FROM auth.users WHERE id = v_app.auth_user_id;

  SELECT id INTO v_id FROM jugadores
  WHERE club_id = p_club_id AND activo = TRUE
    AND ((v_email IS NOT NULL AND lower(email) = lower(v_email))
      OR (v_app.telefono IS NOT NULL AND telefono = v_app.telefono))
  ORDER BY id LIMIT 1;

  IF v_id IS NULL THEN
    INSERT INTO jugadores (club_id, nombre, email, telefono, activo)
    VALUES (p_club_id, COALESCE(v_app.nombre_display, 'Jugador App'), v_email, v_app.telefono, TRUE)
    RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_jugador_del_club(BIGINT, UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_sumar_a_reserva(
  p_reserva_id BIGINT, p_jugador_app_id UUID, p_invita_id UUID
) RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_r reservas%ROWTYPE;
  v_cupo INTEGER;
  v_jugador_id BIGINT;
  v_participante_id BIGINT;
BEGIN
  SELECT * INTO v_r FROM reservas WHERE id = p_reserva_id FOR UPDATE;
  IF NOT FOUND OR v_r.estado = 'cancelada' OR v_r.fecha + v_r.hora_inicio < fn_ahora_ar() THEN
    RAISE EXCEPTION 'El turno ya no está disponible.';
  END IF;
  IF v_r.club_confirmada_en IS NULL AND v_r.mp_estado IS DISTINCT FROM 'confirmada' THEN
    RAISE EXCEPTION 'El club todavía no confirmó este turno.';
  END IF;

  v_jugador_id := fn_jugador_del_club(v_r.club_id, p_jugador_app_id);
  SELECT id INTO v_participante_id FROM reserva_jugadores
  WHERE reserva_id = v_r.id AND jugador_id = v_jugador_id LIMIT 1;

  IF v_participante_id IS NULL THEN
    SELECT fn_cupo_jugadores(deporte) INTO v_cupo FROM canchas WHERE id = v_r.cancha_id;
    IF v_cupo IS NOT NULL AND (
      SELECT COUNT(*) FROM reserva_jugadores WHERE reserva_id = v_r.id AND tipo = 'jugador'
    ) >= v_cupo THEN
      RAISE EXCEPTION 'El equipo ya está completo.';
    END IF;
    INSERT INTO reserva_jugadores (club_id, reserva_id, jugador_id, es_titular, tipo)
    VALUES (v_r.club_id, v_r.id, v_jugador_id, FALSE, 'jugador')
    RETURNING id INTO v_participante_id;
  END IF;

  IF p_invita_id <> p_jugador_app_id THEN
    INSERT INTO reserva_invitaciones (
      club_id, reserva_id, invita_jugador_app_id, invitado_jugador_app_id, estado, respondida_en
    ) VALUES (v_r.club_id, v_r.id, p_invita_id, p_jugador_app_id, 'aceptada', NOW())
    ON CONFLICT (reserva_id, invitado_jugador_app_id)
    DO UPDATE SET estado = 'aceptada', respondida_en = NOW();
  END IF;
  RETURN v_participante_id;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_sumar_a_reserva(BIGINT, UUID, UUID) FROM PUBLIC, anon, authenticated;

-- ── 4. Invitaciones a una reserva ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_invitar_amigo_a_reserva(
  p_reserva_id BIGINT, p_amigo_jugador_app_id UUID
) RETURNS public.reserva_invitaciones
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo UUID := current_jugador_app_id();
  v_r reservas%ROWTYPE;
  v_cupo INTEGER;
  v_inv reserva_invitaciones;
BEGIN
  IF v_yo IS NULL THEN RAISE EXCEPTION 'Perfil de jugador no encontrado.'; END IF;
  SELECT * INTO v_r FROM reservas
  WHERE id = p_reserva_id AND jugador_app_id = v_yo FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La reserva no pertenece a tu cuenta.'; END IF;
  IF v_r.estado = 'cancelada' OR v_r.fecha + v_r.hora_inicio < fn_ahora_ar() THEN
    RAISE EXCEPTION 'La reserva ya no está disponible para invitaciones.';
  END IF;
  IF v_r.mp_estado IS DISTINCT FROM 'confirmada' AND v_r.club_confirmada_en IS NULL THEN
    RAISE EXCEPTION 'El club debe confirmar el turno antes de invitar amigos.';
  END IF;
  IF p_amigo_jugador_app_id = v_yo THEN
    RAISE EXCEPTION 'No podés invitarte a vos mismo.';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM jugador_amigos
    WHERE jugador_app_id_1 = LEAST(v_yo, p_amigo_jugador_app_id)
      AND jugador_app_id_2 = GREATEST(v_yo, p_amigo_jugador_app_id)
      AND confirmado = TRUE
  ) THEN
    RAISE EXCEPTION 'Solo podés invitar amigos confirmados.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM reserva_invitaciones WHERE reserva_id = v_r.id
      AND invitado_jugador_app_id = p_amigo_jugador_app_id AND estado <> 'rechazada'
  ) THEN
    RAISE EXCEPTION 'Este amigo ya fue invitado a la reserva.';
  END IF;

  SELECT fn_cupo_jugadores(deporte) INTO v_cupo FROM canchas WHERE id = v_r.cancha_id;
  IF v_cupo IS NOT NULL AND
     (SELECT COUNT(*) FROM reserva_jugadores WHERE reserva_id = v_r.id AND tipo = 'jugador')
     + (SELECT COUNT(*) FROM reserva_invitaciones WHERE reserva_id = v_r.id AND estado = 'pendiente')
     >= v_cupo THEN
    RAISE EXCEPTION 'Ya invitaste a todos los que entran en la cancha.';
  END IF;

  INSERT INTO reserva_invitaciones (
    club_id, reserva_id, invita_jugador_app_id, invitado_jugador_app_id
  ) VALUES (v_r.club_id, v_r.id, v_yo, p_amigo_jugador_app_id)
  ON CONFLICT (reserva_id, invitado_jugador_app_id)
  DO UPDATE SET estado = 'pendiente', invita_jugador_app_id = v_yo,
    creada_en = NOW(), respondida_en = NULL
  RETURNING * INTO v_inv;
  RETURN v_inv;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_cancelar_invitacion_reserva(p_invitacion_id BIGINT)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  -- Solo las que nadie respondió. Quien ya aceptó figura en la cuenta del
  -- club: sacarlo lo decide el club.
  DELETE FROM reserva_invitaciones
  WHERE id = p_invitacion_id AND estado = 'pendiente'
    AND invita_jugador_app_id = current_jugador_app_id();
  IF NOT FOUND THEN RAISE EXCEPTION 'La invitación ya fue respondida.'; END IF;
  DELETE FROM notificaciones
  WHERE tipo = 'invitacion_reserva' AND metadata->>'invitacion_id' = p_invitacion_id::TEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_cancelar_invitacion_reserva(BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_cancelar_invitacion_reserva(BIGINT) TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_responder_invitacion_reserva(
  p_invitacion_id BIGINT, p_aceptar BOOLEAN
) RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo UUID := current_jugador_app_id();
  v_inv reserva_invitaciones;
  v_participante_id BIGINT;
  v_res JSONB;
BEGIN
  IF v_yo IS NULL THEN RAISE EXCEPTION 'Perfil de jugador no encontrado.'; END IF;
  SELECT * INTO v_inv FROM reserva_invitaciones
  WHERE id = p_invitacion_id AND invitado_jugador_app_id = v_yo AND estado = 'pendiente'
  FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'La invitación no existe o ya fue respondida.'; END IF;

  IF NOT p_aceptar THEN
    UPDATE reserva_invitaciones SET estado = 'rechazada', respondida_en = NOW()
    WHERE id = p_invitacion_id;
    RETURN jsonb_build_object('estado', 'rechazada', 'reserva_id', v_inv.reserva_id,
      'invita_jugador_app_id', v_inv.invita_jugador_app_id);
  END IF;

  v_participante_id := fn_sumar_a_reserva(v_inv.reserva_id, v_yo, v_inv.invita_jugador_app_id);
  SELECT jsonb_build_object('estado', 'aceptada', 'reserva_id', r.id, 'club_id', r.club_id,
    'club_nombre', cl.nombre, 'cancha_nombre', ca.nombre, 'fecha', r.fecha,
    'hora_inicio', r.hora_inicio, 'invita_jugador_app_id', v_inv.invita_jugador_app_id,
    'participante_id', v_participante_id)
  INTO v_res
  FROM reservas r JOIN clubes cl ON cl.id = r.club_id JOIN canchas ca ON ca.id = r.cancha_id
  WHERE r.id = v_inv.reserva_id;
  RETURN v_res;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_avisar_invitacion_reserva()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_club TEXT; v_cancha TEXT; v_fecha DATE; v_hora TIME;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.estado = OLD.estado THEN RETURN NULL; END IF;
  SELECT cl.nombre, ca.nombre, r.fecha, r.hora_inicio INTO v_club, v_cancha, v_fecha, v_hora
  FROM reservas r JOIN clubes cl ON cl.id = r.club_id JOIN canchas ca ON ca.id = r.cancha_id
  WHERE r.id = NEW.reserva_id;

  IF NEW.estado = 'pendiente' THEN
    PERFORM fn_avisar_jugador(NEW.invitado_jugador_app_id, 'invitacion_reserva',
      (SELECT nombre_display FROM jugadores_app WHERE id = NEW.invita_jugador_app_id) || ' te invita a jugar',
      v_club || ', ' || to_char(v_fecha, 'DD/MM') || ' a las ' || to_char(v_hora, 'HH24:MI'),
      jsonb_build_object('invitacion_id', NEW.id, 'reserva_id', NEW.reserva_id, 'club_id', NEW.club_id,
        'club_nombre', v_club, 'cancha_nombre', v_cancha, 'fecha', v_fecha, 'hora_inicio', v_hora,
        'jugador_app_id', NEW.invita_jugador_app_id),
      '/player/avisos');
  ELSIF NEW.invita_jugador_app_id IS DISTINCT FROM current_jugador_app_id() THEN
    PERFORM fn_avisar_jugador(NEW.invita_jugador_app_id,
      CASE WHEN NEW.estado = 'aceptada' THEN 'invitacion_aceptada' ELSE 'invitacion_rechazada' END,
      (SELECT nombre_display FROM jugadores_app WHERE id = NEW.invitado_jugador_app_id)
        || CASE WHEN NEW.estado = 'aceptada' THEN ' se sumó a tu partido' ELSE ' no puede jugar' END,
      v_club || ', ' || to_char(v_fecha, 'DD/MM') || ' a las ' || to_char(v_hora, 'HH24:MI'),
      jsonb_build_object('invitacion_id', NEW.id, 'reserva_id', NEW.reserva_id,
        'jugador_app_id', NEW.invitado_jugador_app_id),
      '/player/partidos');
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_avisar_invitacion_reserva ON public.reserva_invitaciones;
CREATE TRIGGER trg_avisar_invitacion_reserva AFTER INSERT OR UPDATE ON public.reserva_invitaciones
  FOR EACH ROW EXECUTE FUNCTION public.fn_avisar_invitacion_reserva();

-- Link para invitar a quien no es amigo (WhatsApp).
CREATE TABLE IF NOT EXISTS public.reserva_links (
  token UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  club_id BIGINT NOT NULL REFERENCES public.clubes(id) ON DELETE CASCADE,
  reserva_id BIGINT NOT NULL UNIQUE REFERENCES public.reservas(id) ON DELETE CASCADE,
  creado_por UUID NOT NULL REFERENCES public.jugadores_app(id) ON DELETE CASCADE,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE public.reserva_links ENABLE ROW LEVEL SECURITY; -- solo por funciones
REVOKE ALL ON public.reserva_links FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_link_invitacion_reserva(p_reserva_id BIGINT)
RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo UUID := current_jugador_app_id();
  v_club BIGINT;
  v_token UUID;
BEGIN
  SELECT club_id INTO v_club FROM reservas
  WHERE id = p_reserva_id AND jugador_app_id = v_yo AND estado <> 'cancelada'
    AND (club_confirmada_en IS NOT NULL OR mp_estado = 'confirmada');
  IF NOT FOUND THEN RAISE EXCEPTION 'El turno tiene que estar confirmado para compartirlo.'; END IF;
  INSERT INTO reserva_links (club_id, reserva_id, creado_por) VALUES (v_club, p_reserva_id, v_yo)
  ON CONFLICT (reserva_id) DO NOTHING;
  SELECT token INTO v_token FROM reserva_links WHERE reserva_id = p_reserva_id;
  RETURN v_token;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_link_invitacion_reserva(BIGINT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_link_invitacion_reserva(BIGINT) TO authenticated;

-- Quien tiene el link ve el turno sin iniciar sesión. Solo nombres de pila.
CREATE OR REPLACE FUNCTION public.fn_ver_invitacion_link(p_token UUID)
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'reserva_id', r.id,
    'invita', split_part(ja.nombre_display, ' ', 1),
    'club_nombre', cl.nombre, 'cancha_nombre', ca.nombre, 'cubierta', ca.cubierta,
    'fecha', r.fecha, 'hora_inicio', r.hora_inicio, 'hora_fin', r.hora_fin,
    'duracion_min', r.duracion_min,
    'cupo', fn_cupo_jugadores(ca.deporte),
    'jugadores', (
      SELECT COALESCE(jsonb_agg(split_part(COALESCE(j.nombre, rj.nombre_libre, 'Jugador'), ' ', 1)
        ORDER BY rj.es_titular DESC, rj.id), '[]'::JSONB)
      FROM reserva_jugadores rj LEFT JOIN jugadores j ON j.id = rj.jugador_id
      WHERE rj.reserva_id = r.id AND rj.tipo = 'jugador'),
    'vigente', r.estado <> 'cancelada' AND r.fecha + r.hora_inicio > fn_ahora_ar(),
    'es_mia', r.jugador_app_id = current_jugador_app_id(),
    'ya_acepte', EXISTS (
      SELECT 1 FROM reserva_invitaciones ri WHERE ri.reserva_id = r.id
        AND ri.invitado_jugador_app_id = current_jugador_app_id() AND ri.estado = 'aceptada')
  )
  FROM reserva_links l
  JOIN reservas r ON r.id = l.reserva_id
  JOIN clubes cl ON cl.id = r.club_id
  JOIN canchas ca ON ca.id = r.cancha_id
  JOIN jugadores_app ja ON ja.id = l.creado_por
  WHERE l.token = p_token
$$;
REVOKE ALL ON FUNCTION public.fn_ver_invitacion_link(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_ver_invitacion_link(UUID) TO anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_aceptar_invitacion_link(p_token UUID)
RETURNS BIGINT LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo UUID := current_jugador_app_id();
  v_link reserva_links;
BEGIN
  IF v_yo IS NULL THEN RAISE EXCEPTION 'Completá tu perfil para sumarte.'; END IF;
  SELECT * INTO v_link FROM reserva_links WHERE token = p_token;
  IF NOT FOUND THEN RAISE EXCEPTION 'El link no es válido.'; END IF;
  IF v_link.creado_por <> v_yo THEN
    PERFORM fn_sumar_a_reserva(v_link.reserva_id, v_yo, v_link.creado_por);
  END IF;
  RETURN v_link.reserva_id;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_aceptar_invitacion_link(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_aceptar_invitacion_link(UUID) TO authenticated;

-- ── 5. Partidos abiertos ────────────────────────────────────────────────────
-- Los jugadores no pueden leer `reservas` (RLS del club), así que el partido
-- guarda su propia copia de club, cancha, fecha y hora.
CREATE OR REPLACE FUNCTION public.fn_completar_partido_abierto()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_r reservas%ROWTYPE;
  v_tel TEXT;
BEGIN
  IF NEW.reserva_id IS NULL THEN RETURN NEW; END IF;
  SELECT * INTO v_r FROM reservas WHERE id = NEW.reserva_id;
  IF auth.uid() IS NOT NULL THEN
    SELECT fn_normalizar_telefono(telefono) INTO v_tel FROM jugadores_app WHERE id = NEW.organizador_id;
    IF v_r.id IS NULL OR v_r.estado = 'cancelada' OR NOT (
      v_r.jugador_app_id IS NOT DISTINCT FROM NEW.organizador_id
      OR EXISTS (SELECT 1 FROM jugadores j WHERE j.id = v_r.jugador_id
                 AND fn_normalizar_telefono(j.telefono) = v_tel)
    ) THEN
      RAISE EXCEPTION 'Solo podés abrir un partido de una reserva tuya.';
    END IF;
  END IF;
  SELECT cl.nombre, ca.nombre INTO NEW.club_nombre_manual, NEW.cancha_nombre_manual
  FROM canchas ca JOIN clubes cl ON cl.id = ca.club_id WHERE ca.id = v_r.cancha_id;
  NEW.fecha_manual := v_r.fecha;
  NEW.hora_inicio_manual := v_r.hora_inicio;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_completar_partido_abierto ON public.partidos_abiertos;
CREATE TRIGGER trg_completar_partido_abierto BEFORE INSERT ON public.partidos_abiertos
  FOR EACH ROW EXECUTE FUNCTION public.fn_completar_partido_abierto();

UPDATE public.partidos_abiertos p
SET club_nombre_manual = cl.nombre, cancha_nombre_manual = ca.nombre,
    fecha_manual = r.fecha, hora_inicio_manual = r.hora_inicio
FROM public.reservas r
JOIN public.canchas ca ON ca.id = r.cancha_id
JOIN public.clubes cl ON cl.id = r.club_id
WHERE r.id = p.reserva_id AND p.fecha_manual IS NULL;

-- "Solo amigos" ahora se cumple, y un turno cancelado deja de mostrarse.
CREATE OR REPLACE FUNCTION public.fn_puede_ver_partido(
  p_id BIGINT, p_organizador UUID, p_visibilidad TEXT, p_reserva_id BIGINT
) RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT p_organizador = current_jugador_app_id()
    OR EXISTS (SELECT 1 FROM partido_participantes pp
               WHERE pp.partido_abierto_id = p_id AND pp.jugador_app_id = current_jugador_app_id())
    OR (
      NOT EXISTS (SELECT 1 FROM reservas r WHERE r.id = p_reserva_id AND r.estado = 'cancelada')
      AND (p_visibilidad = 'cualquiera' OR EXISTS (
        SELECT 1 FROM jugador_amigos a WHERE a.confirmado
          AND a.jugador_app_id_1 = LEAST(p_organizador, current_jugador_app_id())
          AND a.jugador_app_id_2 = GREATEST(p_organizador, current_jugador_app_id())))
    )
$$;
DROP POLICY IF EXISTS partidos_abiertos_select ON public.partidos_abiertos;
CREATE POLICY partidos_abiertos_select ON public.partidos_abiertos
  FOR SELECT TO authenticated
  USING (public.fn_puede_ver_partido(id, organizador_id, visibilidad::TEXT, reserva_id));

CREATE OR REPLACE FUNCTION public.fn_validar_alta_participante()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo UUID;
  v_p partidos_abiertos%ROWTYPE;
  v_prev partido_participantes%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  v_yo := current_jugador_app_id();
  SELECT * INTO v_p FROM partidos_abiertos WHERE id = NEW.partido_abierto_id;
  IF NOT FOUND OR NOT fn_puede_ver_partido(v_p.id, v_p.organizador_id, v_p.visibilidad::TEXT, v_p.reserva_id) THEN
    RAISE EXCEPTION 'Este partido ya no está disponible.';
  END IF;
  IF NEW.jugador_app_id = v_p.organizador_id THEN
    RAISE EXCEPTION 'Ya sos parte de este partido.';
  END IF;
  IF v_p.fecha_manual + v_p.hora_inicio_manual < fn_ahora_ar() THEN
    RAISE EXCEPTION 'El partido ya empezó.';
  END IF;
  IF (SELECT COUNT(*) FROM partido_participantes
      WHERE partido_abierto_id = v_p.id AND confirmado) >= v_p.faltan_jugadores THEN
    RAISE EXCEPTION 'El partido ya está completo.';
  END IF;

  NEW.confirmado := FALSE;
  NEW.creado_en := NOW();
  NEW.asistio := NULL;
  NEW.calificacion_nivel := NULL;
  NEW.solicitado_by := CASE WHEN v_yo = v_p.organizador_id THEN 'organizador' ELSE 'jugador' END;

  SELECT * INTO v_prev FROM partido_participantes
  WHERE partido_abierto_id = v_p.id AND jugador_app_id = NEW.jugador_app_id;
  IF FOUND THEN
    IF v_prev.confirmado THEN RAISE EXCEPTION 'Ya es parte del partido.'; END IF;
    IF v_prev.creado_en > NOW() - INTERVAL '24 hours' THEN
      RAISE EXCEPTION '%', CASE WHEN v_prev.solicitado_by = NEW.solicitado_by
        THEN 'Ya hay un pedido esperando respuesta.'
        ELSE 'Ya tenés un pedido de este partido para responder en Avisos.' END;
    END IF;
    DELETE FROM partido_participantes WHERE id = v_prev.id; -- vencido: se reinvita
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_validar_alta_participante ON public.partido_participantes;
CREATE TRIGGER trg_validar_alta_participante BEFORE INSERT ON public.partido_participantes
  FOR EACH ROW EXECUTE FUNCTION public.fn_validar_alta_participante();

-- Parte de la 0199. Suma: quién puede aceptar, lugares y hora de Argentina.
CREATE OR REPLACE FUNCTION public.fn_validar_respuesta_participante()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo UUID;
  v_p partidos_abiertos%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  v_yo := current_jugador_app_id();
  SELECT * INTO v_p FROM partidos_abiertos WHERE id = OLD.partido_abierto_id FOR UPDATE;

  IF (NEW.partido_abierto_id, NEW.jugador_app_id, NEW.solicitado_by, NEW.creado_en)
     IS DISTINCT FROM (OLD.partido_abierto_id, OLD.jugador_app_id, OLD.solicitado_by, OLD.creado_en) THEN
    RAISE EXCEPTION 'No se pueden cambiar los datos del pedido.';
  END IF;
  IF (NEW.asistio, NEW.calificacion_nivel) IS DISTINCT FROM (OLD.asistio, OLD.calificacion_nivel)
     AND v_yo IS DISTINCT FROM v_p.organizador_id THEN
    RAISE EXCEPTION 'Solo quien organizó el partido puede calificar.';
  END IF;
  IF NOT (NEW.confirmado AND NOT OLD.confirmado) THEN RETURN NEW; END IF;

  IF OLD.solicitado_by = 'jugador' AND v_yo IS DISTINCT FROM v_p.organizador_id THEN
    RAISE EXCEPTION 'Tu pedido lo tiene que aceptar quien organiza.';
  ELSIF OLD.solicitado_by = 'organizador' AND v_yo IS DISTINCT FROM OLD.jugador_app_id THEN
    RAISE EXCEPTION 'La invitación la tiene que aceptar el jugador.';
  END IF;
  IF v_p.fecha_manual + v_p.hora_inicio_manual < fn_ahora_ar() THEN
    RAISE EXCEPTION 'El partido ya empezó o pasó; la invitación ya no es válida.';
  END IF;
  IF OLD.creado_en IS NULL OR OLD.creado_en < NOW() - INTERVAL '24 hours' THEN
    RAISE EXCEPTION 'La invitación venció (24 h). Se puede volver a invitar.';
  END IF;
  IF (SELECT COUNT(*) FROM partido_participantes
      WHERE partido_abierto_id = v_p.id AND confirmado) >= v_p.faltan_jugadores THEN
    RAISE EXCEPTION 'El partido ya está completo.';
  END IF;

  -- Partido con cancha reservada: también entra al turno del club.
  IF v_p.reserva_id IS NOT NULL THEN
    PERFORM fn_sumar_a_reserva(v_p.reserva_id, OLD.jugador_app_id, v_p.organizador_id);
  END IF;
  RETURN NEW;
END;
$$;

-- Un aviso por hecho, con los tipos que la app sabe mostrar.
CREATE OR REPLACE FUNCTION public.fn_trigger_partido_notificacion()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_fila partido_participantes%ROWTYPE;
  v_p partidos_abiertos%ROWTYPE;
  v_org TEXT; v_jug TEXT; v_detalle TEXT; v_meta JSONB;
  v_yo UUID := current_jugador_app_id();
BEGIN
  v_fila := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  SELECT * INTO v_p FROM partidos_abiertos WHERE id = v_fila.partido_abierto_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT nombre_display INTO v_org FROM jugadores_app WHERE id = v_p.organizador_id;
  SELECT nombre_display INTO v_jug FROM jugadores_app WHERE id = v_fila.jugador_app_id;
  v_detalle := concat_ws(', ', v_p.club_nombre_manual,
    to_char(v_p.fecha_manual, 'DD/MM') || ' a las ' || to_char(v_p.hora_inicio_manual, 'HH24:MI'));
  v_meta := jsonb_build_object('partido_id', v_p.id, 'participante_id', v_fila.id,
    'fecha', v_p.fecha_manual, 'hora', v_p.hora_inicio_manual, 'club_nombre', v_p.club_nombre_manual);

  IF TG_OP = 'INSERT' AND NOT NEW.confirmado THEN
    IF NEW.solicitado_by = 'organizador' THEN
      PERFORM fn_avisar_jugador(NEW.jugador_app_id, 'invitacion_partido', v_org || ' te invita a jugar',
        v_detalle, v_meta || jsonb_build_object('jugador_app_id', v_p.organizador_id), '/player/avisos');
    ELSE
      PERFORM fn_avisar_jugador(v_p.organizador_id, 'solicitud_unirse', v_jug || ' quiere sumarse',
        v_detalle, v_meta || jsonb_build_object('jugador_app_id', NEW.jugador_app_id), '/player/avisos');
    END IF;
  ELSIF TG_OP = 'UPDATE' AND NEW.confirmado AND NOT OLD.confirmado THEN
    IF NEW.solicitado_by = 'jugador' THEN
      PERFORM fn_avisar_jugador(NEW.jugador_app_id, 'solicitud_aceptada', 'Estás en el partido de ' || v_org,
        v_detalle, v_meta, '/player/partidos');
    ELSIF v_p.reserva_id IS NULL THEN -- con reserva ya avisó reserva_invitaciones
      PERFORM fn_avisar_jugador(v_p.organizador_id, 'invitacion_aceptada', v_jug || ' se sumó a tu partido',
        v_detalle, v_meta, '/player/abiertos');
    END IF;
  ELSIF TG_OP = 'DELETE' AND NOT OLD.confirmado AND v_yo IS NOT NULL
        AND OLD.creado_en > NOW() - INTERVAL '24 hours' THEN
    IF OLD.solicitado_by = 'jugador' AND v_yo = v_p.organizador_id THEN
      PERFORM fn_avisar_jugador(OLD.jugador_app_id, 'solicitud_rechazada', 'No quedó lugar en el partido de ' || v_org,
        v_detalle, v_meta, '/player/abiertos');
    ELSIF OLD.solicitado_by = 'organizador' AND v_yo = OLD.jugador_app_id THEN
      PERFORM fn_avisar_jugador(v_p.organizador_id, 'invitacion_rechazada', v_jug || ' no puede jugar',
        v_detalle, v_meta, '/player/abiertos');
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trigger_partido_participante_notificacion ON public.partido_participantes;
CREATE TRIGGER trigger_partido_participante_notificacion
  AFTER INSERT OR UPDATE OR DELETE ON public.partido_participantes
  FOR EACH ROW EXECUTE FUNCTION public.fn_trigger_partido_notificacion();

-- Quien aceptó una invitación a una reserva abierta ocupa un lugar: al
-- completarse el equipo, los pedidos nuevos fallan en fn_sumar_a_reserva.

-- ── 6. Desafíos ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.fn_crear_desafio(
  p_jugador_app_id_para UUID, p_club_id BIGINT, p_cancha_id BIGINT, p_fecha DATE,
  p_hora_inicio TIME, p_duracion_min INTEGER, p_mensaje TEXT DEFAULT NULL
) RETURNS JSON LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo jugadores_app%ROWTYPE;
  v_para jugadores_app%ROWTYPE;
  v_id BIGINT;
BEGIN
  SELECT * INTO v_yo FROM jugadores_app WHERE id = current_jugador_app_id();
  IF NOT FOUND THEN RAISE EXCEPTION 'Completá tu perfil antes'; END IF;
  SELECT * INTO v_para FROM jugadores_app WHERE id = p_jugador_app_id_para AND activo = TRUE;
  IF NOT FOUND THEN RAISE EXCEPTION 'El jugador no existe'; END IF;
  IF v_yo.id = v_para.id THEN RAISE EXCEPTION 'No te podés desafiar a vos mismo'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM jugador_amigos WHERE confirmado
      AND jugador_app_id_1 = LEAST(v_yo.id, v_para.id) AND jugador_app_id_2 = GREATEST(v_yo.id, v_para.id)
  ) THEN RAISE EXCEPTION 'Tienen que ser amigos para desafiarse'; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM canchas c JOIN clubes cl ON cl.id = c.club_id
    WHERE c.id = p_cancha_id AND c.club_id = p_club_id AND c.activa AND cl.activo
  ) THEN RAISE EXCEPTION 'Cancha no disponible'; END IF;
  IF p_fecha + p_hora_inicio < fn_ahora_ar() THEN RAISE EXCEPTION 'Elegí un horario futuro'; END IF;
  IF EXISTS (
    SELECT 1 FROM desafios WHERE jugador_app_id_de = v_yo.id AND jugador_app_id_para = v_para.id
      AND estado = 'pendiente' AND fecha = p_fecha AND hora_inicio = p_hora_inicio
  ) THEN RAISE EXCEPTION 'Ya lo desafiaste para ese horario'; END IF;

  INSERT INTO desafios (jugador_app_id_de, jugador_app_id_para, club_id, cancha_id,
    fecha, hora_inicio, duracion_min, mensaje)
  VALUES (v_yo.id, v_para.id, p_club_id, p_cancha_id, p_fecha, p_hora_inicio, p_duracion_min, p_mensaje)
  RETURNING id INTO v_id;
  RETURN json_build_object('id', v_id, 'desafio_id', v_id, 'estado', 'pendiente',
    'jugador_de_nombre', v_yo.nombre_display, 'jugador_para_nombre', v_para.nombre_display);
END;
$$;

-- Al aceptar se reserva con fn_reservar_desde_app (mismo precio, seña y
-- controles). El turno queda a nombre de quien desafió, que paga la seña.
CREATE OR REPLACE FUNCTION public.fn_aceptar_desafio(p_desafio_id BIGINT)
RETURNS JSON LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo UUID := current_jugador_app_id();
  v_d desafios%ROWTYPE;
  v_res JSON;
  v_reserva_id BIGINT;
  v_jug_yo BIGINT;
  v_jug_de BIGINT;
BEGIN
  SELECT * INTO v_d FROM desafios WHERE id = p_desafio_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Desafío no encontrado'; END IF;
  IF v_yo IS NULL OR v_yo <> v_d.jugador_app_id_para THEN
    RAISE EXCEPTION 'Solo puede aceptarlo quien fue desafiado';
  END IF;
  IF v_d.estado <> 'pendiente' THEN RAISE EXCEPTION 'El desafío ya fue respondido'; END IF;
  IF v_d.fecha + v_d.hora_inicio < fn_ahora_ar() THEN RAISE EXCEPTION 'El horario del desafío ya pasó'; END IF;

  v_res := fn_reservar_desde_app(v_d.cancha_id, v_d.fecha, v_d.hora_inicio, v_d.duracion_min, 'transferencia');
  v_reserva_id := (v_res->>'reserva_id')::BIGINT;
  SELECT jugador_id INTO v_jug_yo FROM reservas WHERE id = v_reserva_id;
  v_jug_de := fn_jugador_del_club(v_d.club_id, v_d.jugador_app_id_de);

  UPDATE reservas SET jugador_id = v_jug_de, jugador_app_id = v_d.jugador_app_id_de
  WHERE id = v_reserva_id;
  UPDATE reserva_jugadores SET jugador_id = v_jug_de
  WHERE reserva_id = v_reserva_id AND es_titular;
  IF v_jug_yo <> v_jug_de THEN
    INSERT INTO reserva_jugadores (club_id, reserva_id, jugador_id, es_titular, tipo)
    VALUES (v_d.club_id, v_reserva_id, v_jug_yo, FALSE, 'jugador');
  END IF;

  -- Antes de la invitación, para que se avise una sola vez.
  UPDATE desafios SET estado = 'aceptado', respondido_en = NOW(), reserva_id_de = v_reserva_id
  WHERE id = p_desafio_id;
  INSERT INTO reserva_invitaciones (club_id, reserva_id, invita_jugador_app_id,
    invitado_jugador_app_id, estado, respondida_en)
  VALUES (v_d.club_id, v_reserva_id, v_d.jugador_app_id_de, v_yo, 'aceptada', NOW());
  RETURN v_res;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_avisar_desafio()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_club TEXT; v_de TEXT; v_para TEXT; v_detalle TEXT;
BEGIN
  SELECT nombre INTO v_club FROM clubes WHERE id = NEW.club_id;
  SELECT nombre_display INTO v_de FROM jugadores_app WHERE id = NEW.jugador_app_id_de;
  SELECT nombre_display INTO v_para FROM jugadores_app WHERE id = NEW.jugador_app_id_para;
  v_detalle := v_club || ', ' || to_char(NEW.fecha, 'DD/MM') || ' a las ' || to_char(NEW.hora_inicio, 'HH24:MI');
  IF TG_OP = 'INSERT' THEN
    PERFORM fn_avisar_jugador(NEW.jugador_app_id_para, 'desafio_recibido', v_de || ' te desafía',
      v_detalle, jsonb_build_object('desafio_id', NEW.id, 'jugador_app_id', NEW.jugador_app_id_de), '/player/avisos');
  ELSIF NEW.estado = 'rechazado' AND OLD.estado = 'pendiente' THEN
    PERFORM fn_avisar_jugador(NEW.jugador_app_id_de, 'desafio_rechazado', v_para || ' no puede aceptar el desafío',
      v_detalle, jsonb_build_object('desafio_id', NEW.id, 'jugador_app_id', NEW.jugador_app_id_para), '/player/perfil');
  END IF; -- aceptado: avisa reserva_invitaciones ("se sumó a tu partido")
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_avisar_desafio ON public.desafios;
CREATE TRIGGER trg_avisar_desafio AFTER INSERT OR UPDATE ON public.desafios
  FOR EACH ROW EXECUTE FUNCTION public.fn_avisar_desafio();

-- Los desafíos se responden solo por función.
DROP POLICY IF EXISTS desafios_update_own ON public.desafios;
DROP POLICY IF EXISTS desafios_insert_own ON public.desafios;

-- ── 7. Mis partidos, precio y resultado ─────────────────────────────────────
-- v2 (app publicada): suma turnos aceptados y usa el día de Argentina.
CREATE OR REPLACE FUNCTION public.fn_mis_reservas_ids(p_yo UUID)
RETURNS SETOF BIGINT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT r.id FROM reservas r WHERE r.jugador_app_id = p_yo
  UNION
  SELECT r.id FROM jugadores_app ja
  JOIN jugadores j ON fn_normalizar_telefono(j.telefono) = fn_normalizar_telefono(ja.telefono)
  JOIN reservas r ON r.jugador_id = j.id
  WHERE ja.id = p_yo AND ja.telefono IS NOT NULL
  UNION
  SELECT ri.reserva_id FROM reserva_invitaciones ri
  WHERE ri.invitado_jugador_app_id = p_yo AND ri.estado = 'aceptada'
$$;
REVOKE ALL ON FUNCTION public.fn_mis_reservas_ids(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_mis_reservas_app_v2()
RETURNS TABLE(id BIGINT, club_id BIGINT, club_nombre TEXT, cancha_nombre TEXT, fecha DATE,
  hora_inicio TIME, hora_fin TIME, duracion_min INTEGER, estado TEXT, monto_total NUMERIC,
  monto_pagado NUMERIC, es_futura BOOLEAN, mp_estado TEXT, club_confirmada_en TIMESTAMPTZ,
  mp_expira_en TIMESTAMPTZ)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  WITH mias AS (
    SELECT r.*, (r.estado <> 'cancelada'
      AND r.fecha + r.hora_inicio + make_interval(mins => r.duracion_min) > fn_ahora_ar()) AS futura
    FROM reservas r
    WHERE r.id IN (SELECT fn_mis_reservas_ids(current_jugador_app_id()))
  ), elegidas AS (
    SELECT * FROM mias WHERE futura
    UNION ALL
    (SELECT * FROM mias WHERE NOT futura ORDER BY fecha DESC, hora_inicio DESC LIMIT 10)
  )
  SELECT e.id, e.club_id, cl.nombre::TEXT, ca.nombre::TEXT, e.fecha, e.hora_inicio, e.hora_fin,
    e.duracion_min, e.estado::TEXT, e.monto_total::NUMERIC, e.monto_pagado::NUMERIC, e.futura,
    CASE WHEN e.mp_estado = 'pre_reserva' AND e.mp_expira_en <= NOW() THEN 'expirada' ELSE e.mp_estado END,
    e.club_confirmada_en, e.mp_expira_en
  FROM elegidas e JOIN canchas ca ON ca.id = e.cancha_id JOIN clubes cl ON cl.id = e.club_id
  ORDER BY e.futura DESC, e.fecha, e.hora_inicio
$$;

CREATE TABLE IF NOT EXISTS public.reserva_resultados (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id) ON DELETE CASCADE,
  reserva_id BIGINT NOT NULL REFERENCES public.reservas(id) ON DELETE CASCADE,
  jugador_app_id UUID NOT NULL REFERENCES public.jugadores_app(id) ON DELETE CASCADE,
  gano BOOLEAN NOT NULL,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (reserva_id, jugador_app_id)
);
ALTER TABLE public.reserva_resultados ENABLE ROW LEVEL SECURITY; -- solo por funciones
REVOKE ALL ON public.reserva_resultados FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_cargar_resultado(p_reserva_id BIGINT, p_gano BOOLEAN)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_yo UUID := current_jugador_app_id();
  v_club BIGINT;
BEGIN
  SELECT r.club_id INTO v_club FROM reservas r
  WHERE r.id = p_reserva_id AND r.id IN (SELECT fn_mis_reservas_ids(v_yo))
    AND r.estado <> 'cancelada'
    AND (r.club_confirmada_en IS NOT NULL OR r.estado <> 'pendiente')
    AND r.fecha + r.hora_inicio + make_interval(mins => r.duracion_min) <= fn_ahora_ar();
  IF NOT FOUND THEN RAISE EXCEPTION 'Podés cargar el resultado cuando termina el partido.'; END IF;
  INSERT INTO reserva_resultados (club_id, reserva_id, jugador_app_id, gano)
  VALUES (v_club, p_reserva_id, v_yo, p_gano)
  ON CONFLICT (reserva_id, jugador_app_id) DO UPDATE SET gano = EXCLUDED.gano;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_cargar_resultado(BIGINT, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_cargar_resultado(BIGINT, BOOLEAN) TO authenticated;

-- Pantallas nuevas: v2 + equipo, permisos y resultado propio.
CREATE OR REPLACE FUNCTION public.fn_mis_partidos_app()
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT COALESCE(jsonb_agg(to_jsonb(m) || jsonb_build_object(
    'es_mia', r.jugador_app_id IS NOT DISTINCT FROM current_jugador_app_id(),
    'monto_sena', r.monto_sena,
    'metodo_pago', r.metodo_pago_pre_reserva,
    'creada_en', r.fecha_alta,
    'direccion', concat_ws(', ', cl.direccion, cl.ciudad),
    'cbu_alias', COALESCE(cl.cbu_alias, cl.config->'deposito'->>'transferencia_alias'),
    'cupo', fn_cupo_jugadores(ca.deporte),
    'tiene_comprobante', EXISTS (SELECT 1 FROM reserva_comprobantes rc WHERE rc.reserva_id = r.id),
    'partido_abierto_id', (SELECT MAX(pa.id) FROM partidos_abiertos pa WHERE pa.reserva_id = r.id),
    'mi_resultado', (SELECT rr.gano FROM reserva_resultados rr
      WHERE rr.reserva_id = r.id AND rr.jugador_app_id = current_jugador_app_id()),
    'jugadores', (
      SELECT COALESCE(jsonb_agg(x.j ORDER BY x.o, x.id), '[]'::JSONB) FROM (
        SELECT CASE WHEN rj.es_titular THEN 0 ELSE 1 END AS o, rj.id,
          jsonb_build_object('nombre', COALESCE(j.nombre, rj.nombre_libre, 'Jugador'),
            'estado', CASE WHEN rj.es_titular THEN 'titular' ELSE 'aceptada' END) AS j
        FROM reserva_jugadores rj LEFT JOIN jugadores j ON j.id = rj.jugador_id
        WHERE rj.reserva_id = r.id AND rj.tipo = 'jugador'
        UNION ALL
        SELECT 2, ri.id, jsonb_build_object('nombre', a.nombre_display, 'estado', 'pendiente',
          'jugador_app_id', a.id, 'invitacion_id', ri.id)
        FROM reserva_invitaciones ri JOIN jugadores_app a ON a.id = ri.invitado_jugador_app_id
        WHERE ri.reserva_id = r.id AND ri.estado = 'pendiente'
      ) x),
    'aceptaron', (SELECT COALESCE(jsonb_agg(ri.invitado_jugador_app_id), '[]'::JSONB)
      FROM reserva_invitaciones ri WHERE ri.reserva_id = r.id AND ri.estado = 'aceptada')
  ) ORDER BY m.es_futura DESC, CASE WHEN m.es_futura THEN m.fecha END, CASE WHEN m.es_futura THEN m.hora_inicio END,
    m.fecha DESC, m.hora_inicio DESC), '[]'::JSONB)
  FROM fn_mis_reservas_app_v2() m
  JOIN reservas r ON r.id = m.id
  JOIN canchas ca ON ca.id = r.cancha_id
  JOIN clubes cl ON cl.id = r.club_id
$$;
REVOKE ALL ON FUNCTION public.fn_mis_partidos_app() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_mis_partidos_app() TO authenticated;

-- Precio y seña ANTES de reservar. Misma búsqueda de tarifa que 0222.
CREATE OR REPLACE FUNCTION public.fn_precio_turno_app(
  p_cancha_id BIGINT, p_fecha DATE, p_hora_inicio TIME, p_duracion_min INTEGER
) RETURNS JSONB LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_c canchas%ROWTYPE;
  v_total NUMERIC;
BEGIN
  SELECT * INTO v_c FROM canchas WHERE id = p_cancha_id AND activa;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cancha no disponible'; END IF;
  SELECT monto INTO v_total FROM tarifas WHERE id = v_c.tarifa_id AND activa;
  IF v_total IS NULL THEN
    SELECT monto INTO v_total FROM tarifas
    WHERE club_id = v_c.club_id AND activa
      AND (vigente_desde IS NULL OR vigente_desde <= p_fecha)
      AND (vigente_hasta IS NULL OR vigente_hasta >= p_fecha)
      AND (dias_semana IS NULL OR EXTRACT(ISODOW FROM p_fecha)::INT = ANY(dias_semana))
      AND ((desde_hora IS NULL AND hasta_hora IS NULL)
        OR (p_hora_inicio >= desde_hora AND p_hora_inicio < hasta_hora))
      AND (duracion_min IS NULL OR duracion_min = p_duracion_min)
    ORDER BY duracion_min NULLS LAST, vigente_desde DESC NULLS LAST LIMIT 1;
  END IF;
  IF v_total IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('total', v_total, 'sena', fn_calcular_sena(p_cancha_id, v_total));
END;
$$;
REVOKE ALL ON FUNCTION public.fn_precio_turno_app(BIGINT, DATE, TIME, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_precio_turno_app(BIGINT, DATE, TIME, INTEGER) TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_mi_resumen_jugador()
RETURNS JSONB LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  WITH mias AS (
    SELECT r.id FROM reservas r
    WHERE r.id IN (SELECT fn_mis_reservas_ids(current_jugador_app_id()))
      AND r.estado <> 'cancelada'
      AND r.fecha + r.hora_inicio + make_interval(mins => r.duracion_min) <= fn_ahora_ar()
  ), junto AS (
    SELECT ri.reserva_id, unnest(ARRAY[ri.invita_jugador_app_id, ri.invitado_jugador_app_id]) AS quien
    FROM reserva_invitaciones ri WHERE ri.estado = 'aceptada' AND ri.reserva_id IN (SELECT id FROM mias)
  )
  SELECT jsonb_build_object(
    'jugados', (SELECT COUNT(*) FROM reserva_resultados WHERE jugador_app_id = current_jugador_app_id()),
    'ganados', (SELECT COUNT(*) FROM reserva_resultados WHERE jugador_app_id = current_jugador_app_id() AND gano),
    'veces', (SELECT COALESCE(jsonb_object_agg(quien, n), '{}'::JSONB) FROM (
      SELECT quien, COUNT(DISTINCT reserva_id) n FROM junto
      WHERE quien <> current_jugador_app_id() GROUP BY quien) z)
  )
$$;
REVOKE ALL ON FUNCTION public.fn_mi_resumen_jugador() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_mi_resumen_jugador() TO authenticated;

-- Perfil propio por función: deja lista la app para la 0225.
CREATE OR REPLACE FUNCTION public.fn_mi_telefono()
RETURNS TEXT LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$ SELECT telefono FROM jugadores_app WHERE auth_user_id = auth.uid() $$;
REVOKE ALL ON FUNCTION public.fn_mi_telefono() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_mi_telefono() TO authenticated;

CREATE OR REPLACE FUNCTION public.fn_guardar_perfil_jugador(
  p_nombre TEXT, p_telefono TEXT, p_alias TEXT DEFAULT NULL, p_genero TEXT DEFAULT NULL,
  p_categoria TEXT DEFAULT NULL, p_foto_url TEXT DEFAULT NULL
) RETURNS UUID LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_id UUID;
BEGIN
  IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Sin sesión activa'; END IF;
  IF COALESCE(btrim(p_nombre), '') = '' THEN RAISE EXCEPTION 'Escribí tu nombre'; END IF;
  INSERT INTO jugadores_app AS ja (auth_user_id, nombre_display, nombre_corto, telefono, alias, genero, categoria, foto_url)
  VALUES (auth.uid(), btrim(p_nombre), split_part(btrim(p_nombre), ' ', 1), NULLIF(btrim(p_telefono), ''),
    NULLIF(btrim(p_alias), ''), NULLIF(p_genero, ''), NULLIF(p_categoria, ''), NULLIF(p_foto_url, ''))
  ON CONFLICT (auth_user_id) DO UPDATE SET nombre_display = EXCLUDED.nombre_display,
    nombre_corto = EXCLUDED.nombre_corto, telefono = EXCLUDED.telefono,
    -- NULL = no se tocó ese dato; '' = lo borró.
    alias = CASE WHEN p_alias IS NULL THEN ja.alias ELSE EXCLUDED.alias END,
    genero = CASE WHEN p_genero IS NULL THEN ja.genero ELSE EXCLUDED.genero END,
    categoria = CASE WHEN p_categoria IS NULL THEN ja.categoria ELSE EXCLUDED.categoria END,
    foto_url = CASE WHEN p_foto_url IS NULL THEN ja.foto_url ELSE EXCLUDED.foto_url END
  RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION public.fn_guardar_perfil_jugador(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_guardar_perfil_jugador(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- ── 8. Tiempo real (respeta RLS) ────────────────────────────────────────────
DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['partidos_abiertos', 'partido_participantes', 'jugador_amigos', 'desafios'] LOOP
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
       AND NOT EXISTS (SELECT 1 FROM pg_publication_tables
                       WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = t) THEN
      EXECUTE format('ALTER PUBLICATION supabase_realtime ADD TABLE public.%I', t);
    END IF;
  END LOOP;
END $$;

COMMIT;
