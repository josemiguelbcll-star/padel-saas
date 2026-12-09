-- 0200 — Comprobantes de pago subidos por el jugador desde la app.
--
-- El jugador puede cargar la foto/PDF del comprobante de la seña cuando paga
-- por fuera del sistema (transferencia manual, efectivo en otra sede, etc.).
-- El club los ve desde el módulo Reservas MatchGo para verificar y aprobar.
--
-- Estructura de archivos en Storage: {auth_user_id}/{reserva_id}/{uuid}.{ext}
-- (el primer segmento es el auth.uid() del jugador, igual que el bucket avatars).

-- ── Bucket ───────────────────────────────────────────────────────────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'comprobantes-pagos',
  'comprobantes-pagos',
  true,          -- lectura pública por URL (paths con UUID, no adivinables)
  8388608,       -- 8 MB por archivo
  ARRAY['image/jpeg','image/png','image/webp','image/heic','image/heif','application/pdf']
)
ON CONFLICT (id) DO NOTHING;

-- Lectura pública (el club abre la URL directo; los paths son UUIDs)
CREATE POLICY "comprobantes_public_read"
  ON storage.objects FOR SELECT TO public
  USING (bucket_id = 'comprobantes-pagos');

-- Cada usuario autenticado solo sube/borra dentro de su propia carpeta {uid}/*
CREATE POLICY "comprobantes_own_insert"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'comprobantes-pagos'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

CREATE POLICY "comprobantes_own_delete"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'comprobantes-pagos'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

-- ── Tabla ────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.reserva_comprobantes (
  id BIGSERIAL PRIMARY KEY,
  club_id BIGINT NOT NULL REFERENCES public.clubes(id) ON DELETE CASCADE,
  reserva_id BIGINT NOT NULL REFERENCES public.reservas(id) ON DELETE CASCADE,
  jugador_app_id UUID REFERENCES public.jugadores_app(id) ON DELETE SET NULL,
  storage_path TEXT NOT NULL,
  mime_type TEXT,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS reserva_comprobantes_reserva_idx
  ON public.reserva_comprobantes(reserva_id);

ALTER TABLE public.reserva_comprobantes ENABLE ROW LEVEL SECURITY;

-- Lectura: staff del club (current_club_id) o el jugador dueño del comprobante.
CREATE POLICY "reserva_comprobantes_select"
  ON public.reserva_comprobantes FOR SELECT TO authenticated
  USING (
    club_id = public.current_club_id()
    OR jugador_app_id IN (
      SELECT id FROM public.jugadores_app WHERE auth_user_id = auth.uid()
    )
  );

-- Alta: solo el jugador dueño, y solo sobre reservas que le pertenecen.
CREATE POLICY "reserva_comprobantes_insert"
  ON public.reserva_comprobantes FOR INSERT TO authenticated
  WITH CHECK (
    jugador_app_id IN (
      SELECT id FROM public.jugadores_app WHERE auth_user_id = auth.uid()
    )
    AND EXISTS (
      SELECT 1 FROM public.reservas r
      WHERE r.id = reserva_id
        AND r.club_id = club_id
        AND r.jugador_app_id = reserva_comprobantes.jugador_app_id
    )
  );

-- Baja: el dueño del comprobante o un admin del club.
CREATE POLICY "reserva_comprobantes_delete"
  ON public.reserva_comprobantes FOR DELETE TO authenticated
  USING (
    jugador_app_id IN (
      SELECT id FROM public.jugadores_app WHERE auth_user_id = auth.uid()
    )
    OR (club_id = public.current_club_id() AND public.current_user_rol() = 'admin')
  );
