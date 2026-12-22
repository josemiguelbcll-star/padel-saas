// Edge Function: whatsapp-test
//
// Envía un mensaje de PRUEBA con la plantilla configurada del club a un
// número dado. Sirve para validar credenciales de Meta (phone_number_id +
// access_token) y que la plantilla esté aprobada, antes de activar los
// recordatorios automáticos.
//
// Auth: requiere JWT de un usuario ADMIN del club (club_id en el body).
// El access_token del club nunca sale del servidor.
//
// Body: { club_id: number, telefono: string }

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

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405);

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL');
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !anonKey || !serviceRoleKey) {
      return json({ error: 'Env vars incompletas.' }, 500);
    }

    const authHeader = req.headers.get('Authorization') ?? '';
    if (!authHeader.startsWith('Bearer ')) {
      return json({ error: 'No autorizado.' }, 401);
    }
    const userJwt = authHeader.slice('Bearer '.length);

    // Cliente con el JWT del usuario para validar identidad y rol.
    const userClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false },
      global: { headers: { Authorization: `Bearer ${userJwt}` } },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser();
    if (userError || !userData?.user) {
      return json({ error: 'Sesión inválida.' }, 401);
    }

    const body = await req.json().catch(() => null);
    const clubId = Number(body?.club_id);
    const telefonoRaw = typeof body?.telefono === 'string' ? body.telefono : '';
    if (!Number.isInteger(clubId) || clubId <= 0) {
      return json({ error: 'club_id inválido.' }, 400);
    }

    // Verificar que el usuario sea admin ACTIVO de ese club.
    const { data: usuario } = await userClient
      .from('usuarios')
      .select('id, rol, activo')
      .eq('id', userData.user.id)
      .eq('club_id', clubId)
      .maybeSingle();

    if (!usuario || usuario.rol !== 'admin' || usuario.activo !== true) {
      return json({ error: 'Solo un administrador del club puede enviar pruebas.' }, 403);
    }

    const telefono = normalizarTelefonoMeta(telefonoRaw);
    if (!telefono) {
      return json(
        { error: 'Teléfono inválido. Usá formato argentino: 3874211234 (Salta) o 11XXXXXXXX (CABA).' },
        400,
      );
    }

    // Config del club con service role (el token no pasa por el cliente).
    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false },
    });
    const { data: cfg } = await admin
      .from('club_whatsapp_config')
      .select('*')
      .eq('club_id', clubId)
      .maybeSingle();

    if (!cfg) {
      return json({ error: 'El club no tiene configuración de WhatsApp. Guardala primero.' }, 400);
    }
    if (!cfg.phone_number_id || !cfg.access_token) {
      return json({ error: 'Faltan phone_number_id o access_token en la configuración.' }, 400);
    }

    const { data: club } = await admin
      .from('clubes')
      .select('nombre')
      .eq('id', clubId)
      .single();

    const templateName = cfg.template_name ?? 'recordatorio_turno';
    const idioma = cfg.idioma_template ?? 'es_AR';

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
                  { type: 'text', text: 'Jugador de prueba' },
                  { type: 'text', text: club?.nombre ?? 'tu club' },
                  { type: 'text', text: 'Cancha 1' },
                  { type: 'text', text: '21/12/2026' },
                  { type: 'text', text: '20:00' },
                ],
              },
            ],
          },
        }),
      },
    );

    const payload = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = payload?.error?.message ?? `HTTP ${resp.status}`;
      const details = payload?.error?.error_data?.details ?? '';
      return json(
        {
          error: `Meta API rechazó el envío: ${msg}${details ? ` — ${details}` : ''}`,
          meta_error: payload?.error ?? null,
        },
        502,
      );
    }

    return json({
      ok: true,
      message_id: payload?.messages?.[0]?.id ?? null,
      detalle: 'Mensaje de prueba enviado. Revisá el WhatsApp del número destino.',
    });
  } catch (err) {
    console.error('[wa-test] unhandled:', err);
    return json(
      { error: err instanceof Error ? err.message : 'Error interno.' },
      500,
    );
  }
});
