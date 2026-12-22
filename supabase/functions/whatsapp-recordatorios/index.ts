// Edge Function: whatsapp-recordatorios
//
// Fase 1 de la integración WhatsApp (migración 0212): envía el recordatorio
// diario a los titulares de turnos fijos el día de su turno, vía Meta Cloud
// API (plantilla aprobada — los mensajes proactivos fuera de la ventana de
// 24hs lo requieren).
//
// Programación: correr UNA VEZ por día a las 08:00 hora Argentina
// (11:00 UTC — Argentina no tiene DST). Ver opciones en 0212.
//
// Auth: SOLO acepta requests con Authorization: Bearer <service_role_key>
// (cron/pg_net). Nunca exponer con verify_jwt=false + anon key.
//
// Lógica:
//   1. reservas de HOY (fecha en America/Argentina/Buenos_Aires) con
//      turno_fijo_id NOT NULL y estado != 'cancelada'.
//   2. Por cada una: salta si ya existe envío 'enviado' para esa reserva.
//   3. club_whatsapp_config.activo + credenciales completas → si no, skip.
//   4. Teléfono del jugador normalizado (misma regla que fn_normalizar_telefono).
//   5. POST a graph.facebook.com/v21.0/{phone_number_id}/messages con el
//      template configurado (5 params: nombre, club, cancha, fecha, hora).
//   6. Log en whatsapp_recordatorios_envios (UNIQUE reserva_id).

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
};

const GRAPH_API_VERSION = 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_API_VERSION}`;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });
}

/**
 * Misma normalización que fn_normalizar_telefono (0078): AR a +54XXXXXXXXXX.
 * Devuelve los dígitos para la API de Meta (sin '+', sin '9' móvil).
 */
function normalizarTelefonoMeta(tel: string | null | undefined): string | null {
  if (!tel) return null;
  const digits = tel.replace(/\D/g, '');
  let rest: string | null = null;

  if (digits.startsWith('54')) {
    rest = digits.slice(2);
    if (rest.startsWith('9') && rest.length === 11) rest = rest.slice(1);
  } else if (digits.startsWith('0')) {
    rest = digits.slice(1);
  } else if (digits.length === 10) {
    rest = digits;
  }

  return rest !== null && rest.length === 10 ? `54${rest}` : null;
}

interface ReservaRow {
  id: number;
  club_id: number;
  fecha: string;
  hora_inicio: string;
  cancha_id: number;
  turno_fijo_id: number;
  canchas: { nombre: string } | null;
  turnos_fijos: {
    id: number;
    jugador_id: number | null;
    nombre_libre: string | null;
    jugadores: { id: number; nombre: string; telefono: string | null } | null;
  } | null;
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceRoleKey) {
      return json({ error: 'Env vars incompletas.' }, 500);
    }

    // Auth: solo service_role (cron). Acepta también el header x-cron-secret
    // por las dudas, pero el Bearer service key es el camino estándar.
    const auth = req.headers.get('Authorization') ?? '';
    if (auth !== `Bearer ${serviceRoleKey}`) {
      return json({ error: 'No autorizado.' }, 401);
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false },
    });

    // ── 1. Reservas de hoy materializadas desde turnos fijos ──
    const { data: reservas, error: resError } = await supabase
      .from('reservas')
      .select(
        'id, club_id, fecha, hora_inicio, cancha_id, turno_fijo_id,' +
          ' canchas(nombre),' +
          ' turnos_fijos(id, jugador_id, nombre_libre,' +
          '   jugadores(id, nombre, telefono))',
      )
      .not('turno_fijo_id', 'is', null)
      .neq('estado', 'cancelada')
      .eq('fecha', new Date().toLocaleDateString('en-CA', {
        timeZone: 'America/Argentina/Buenos_Aires',
      }));

    if (resError) {
      console.error('[wa-recordatorios] error querying reservas:', resError);
      return json({ error: 'No pudimos leer las reservas.' }, 500);
    }

    const rows = (reservas ?? []) as unknown as ReservaRow[];
    if (rows.length === 0) {
      return json({ ok: true, procesadas: 0, enviados: 0, omitidos: 0, fallidos: 0 });
    }

    // ── 2. Configs de WhatsApp de los clubes involucrados ──
    const clubIds = [...new Set(rows.map((r) => r.club_id))];
    const { data: configs } = await supabase
      .from('club_whatsapp_config')
      .select('*')
      .in('club_id', clubIds)
      .eq('activo', true);

    const configByClub = new Map(
      (configs ?? []).map((c) => [c.club_id as number, c]),
    );

    // ── 3. Ya enviados hoy (idempotencia) ──
    const reservaIds = rows.map((r) => r.id);
    const { data: yaEnviados } = await supabase
      .from('whatsapp_recordatorios_envios')
      .select('reserva_id')
      .in('reserva_id', reservaIds)
      .eq('estado', 'enviado');
    const enviadasSet = new Set((yaEnviados ?? []).map((e) => e.reserva_id));

    // ── Nombres de clubes para el template ──
    const { data: clubes } = await supabase
      .from('clubes')
      .select('id, nombre')
      .in('id', clubIds);
    const clubNombreById = new Map(
      (clubes ?? []).map((c) => [c.id as number, c.nombre as string]),
    );

    let enviados = 0;
    let omitidos = 0;
    let fallidos = 0;

    for (const r of rows) {
      const cfg = configByClub.get(r.club_id) as
        | {
            phone_number_id?: string | null;
            access_token?: string | null;
            template_name?: string | null;
            idioma_template?: string | null;
          }
        | undefined;
      const turno = r.turnos_fijos;
      const jugador = turno?.jugadores ?? null;
      const titularNombre =
        jugador?.nombre ?? turno?.nombre_libre ?? 'Jugador';
      const telefono = normalizarTelefonoMeta(jugador?.telefono);
      const fechaTurno = r.fecha;
      const [hh, mm] = String(r.hora_inicio).split(':');
      const horaLabel = `${hh}:${mm}`;
      const [yyyy, mo, dd] = fechaTurno.split('-');
      const fechaLabel = `${dd}/${mo}/${yyyy}`;
      const canchaNombre = r.canchas?.nombre ?? 'Cancha';

      const base = {
        club_id: r.club_id,
        reserva_id: r.id,
        turno_fijo_id: r.turno_fijo_id,
        jugador_id: jugador?.id ?? null,
        telefono: telefono ?? (jugador?.telefono ?? ''),
        fecha_turno: fechaTurno,
      };

      // Sin config activa → skip silencioso (no ensucia el log).
      if (!cfg) continue;

      // Ya enviado → skip.
      if (enviadasSet.has(r.id)) continue;

      const registrar = async (
        estado: 'enviado' | 'fallido' | 'omitido',
        extra: { meta_message_id?: string | null; error?: string | null } = {},
      ) => {
        const { error } = await supabase
          .from('whatsapp_recordatorios_envios')
          .upsert(
            {
              ...base,
              estado,
              meta_message_id: extra.meta_message_id ?? null,
              error: extra.error ?? null,
            },
            { onConflict: 'reserva_id' },
          );
        if (error) {
          console.error('[wa-recordatorios] log insert failed:', error);
        }
      };

      // Sin credenciales completas o sin teléfono válido → omitido.
      if (
        !cfg.phone_number_id ||
        !cfg.access_token ||
        !telefono
      ) {
        await registrar('omitido', {
          error: !telefono
            ? 'Jugador sin teléfono válido'
            : 'Config de WhatsApp incompleta',
        });
        omitidos++;
        continue;
      }

      // ── 4. Envío vía Meta Cloud API ──
      const templateName =
        (cfg.template_name as string | null) ?? 'recordatorio_turno';
      const idioma = (cfg.idioma_template as string | null) ?? 'es_AR';

      try {
        const resp = await fetch(
          `${GRAPH_BASE}/${cfg.phone_number_id}/messages`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${cfg.access_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              messaging_product: 'whatsapp',
              to: telefono,
              type: 'template',
              template: {
                name: templateName,
                language: { code: idioma },
                components: [
                  {
                    type: 'body',
                    parameters: [
                      { type: 'text', text: titularNombre },
                      { type: 'text', text: clubNombreById.get(r.club_id) ?? '' },
                      { type: 'text', text: canchaNombre },
                      { type: 'text', text: fechaLabel },
                      { type: 'text', text: horaLabel },
                    ],
                  },
                ],
              },
            }),
          },
        );

        const payload = await resp.json().catch(() => ({}));

        if (!resp.ok) {
          const msg =
            payload?.error?.message ??
            `HTTP ${resp.status}`;
          console.error(
            `[wa-recordatorios] Meta API error reserva ${r.id}:`,
            payload,
          );
          await registrar('fallido', { error: msg });
          fallidos++;
          continue;
        }

        const messageId = payload?.messages?.[0]?.id ?? null;
        await registrar('enviado', { meta_message_id: messageId });
        enviados++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Error de red';
        console.error(`[wa-recordatorios] fetch failed reserva ${r.id}:`, err);
        await registrar('fallido', { error: msg });
        fallidos++;
      }
    }

    return json({
      ok: true,
      procesadas: rows.length,
      enviados,
      omitidos,
      fallidos,
    });
  } catch (err) {
    console.error('[wa-recordatorios] unhandled:', err);
    return json(
      { error: err instanceof Error ? err.message : 'Error interno.' },
      500,
    );
  }
});
