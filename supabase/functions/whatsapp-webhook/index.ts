// Edge Function: whatsapp-webhook
//
// Webhook de WhatsApp Business Platform (Meta Cloud API).
//
// GET  → handshake de verificación de Meta:
//        ?hub.mode=subscribe&hub.verify_token=<X>&hub.challenge=<Y>
//        Responde el challenge en texto plano si el token coincide.
//
// POST → mensajes entrantes de WhatsApp. Se persisten en
//        whatsapp_mensajes_recibidos (0213) resueltos al club por
//        metadata.phone_number_id → club_whatsapp_config.
//        SIEMPRE responde 200 rápido (Meta reintenta si tarda).
//
// IMPORTANTE — deploy:
//   - verify_jwt debe estar OFF para esta función (Meta llama sin JWT).
//   - Configurar en la app de Meta: WhatsApp → Configuración → Webhook:
//       URL de devolución de llamada:
//         https://bpvpxjwripilymetfujz.supabase.co/functions/v1/whatsapp-webhook
//       Token de verificación: el valor de WHATSAPP_WEBHOOK_VERIFY_TOKEN
//       (secret de la función — `supabase secrets set`).
//
// El verify token NO es el access token de Meta: es un string que
// elegimos nosotros y que Meta devuelve en el handshake.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

function plain(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain' } });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// ── GET: verificación del webhook ──────────────────────────────────────────
async function handleVerify(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge');
  const expected = Deno.env.get('WHATSAPP_WEBHOOK_VERIFY_TOKEN');

  if (!expected) {
    console.error('[wa-webhook] falta WHATSAPP_WEBHOOK_VERIFY_TOKEN');
    return plain('server misconfigured', 500);
  }

  if (mode === 'subscribe' && token === expected && challenge) {
    console.log('[wa-webhook] verify OK');
    return plain(challenge);
  }
  return plain('forbidden', 403);
}

// ── POST: mensajes entrantes ────────────────────────────────────────────────
interface WaMessage {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  image?: unknown;
  document?: { filename?: string };
  contacts?: unknown;
}

async function handleIncoming(req: Request): Promise<Response> {
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!supabaseUrl || !serviceRoleKey) {
    return json({ error: 'env' }, 500);
  }

  let payload: {
    entry?: Array<{
      changes?: Array<{
        value?: {
          metadata?: { phone_number_id?: string; display_phone_number?: string };
          contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>;
          messages?: WaMessage[];
        };
      }>;
    }>;
  };
  try {
    payload = await req.json();
  } catch {
    return json({ ok: true }); // siempre 200 — Meta reintenta ante errores
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false },
  });

  const rows: Array<Record<string, unknown>> = [];

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value?.messages?.length) continue;

      const phoneNumberId = value.metadata?.phone_number_id ?? null;

      // Club dueño de ese número.
      let clubId: number | null = null;
      if (phoneNumberId) {
        const { data: cfg } = await supabase
          .from('club_whatsapp_config')
          .select('club_id')
          .eq('phone_number_id', phoneNumberId)
          .maybeSingle();
        clubId = (cfg?.club_id as number | undefined) ?? null;
      }

      const contactNameByWaId = new Map<string, string>();
      for (const c of value.contacts ?? []) {
        if (c.wa_id) contactNameByWaId.set(c.wa_id, c.profile?.name ?? '');
      }

      for (const msg of value.messages) {
        const tipo = msg.type ?? 'text';
        const cuerpo =
          tipo === 'text' ? (msg.text?.body ?? null) :
          tipo === 'image' ? '[imagen]' :
          tipo === 'document' ? `[documento: ${msg.document?.filename ?? ''}]` :
          tipo === 'audio' ? '[audio]' :
          tipo === 'location' ? '[ubicación]' :
          `[${tipo}]`;

        rows.push({
          club_id: clubId,
          phone_number_id: phoneNumberId,
          wa_message_id: msg.id ?? null,
          de_telefono: msg.from ?? '',
          de_nombre: contactNameByWaId.get(msg.from ?? '') || null,
          tipo,
          cuerpo,
          payload: msg,
        });
      }
    }
  }

  if (rows.length > 0) {
    // Upsert por wa_message_id para deduplicar reintentos de Meta.
    const { error } = await supabase
      .from('whatsapp_mensajes_recibidos')
      .upsert(rows, { onConflict: 'wa_message_id', ignoreDuplicates: true });
    if (error) console.error('[wa-webhook] insert failed:', error);
    else console.log(`[wa-webhook] ${rows.length} mensaje(s) guardado(s)`);
  }

  return json({ ok: true });
}

Deno.serve(async (req: Request) => {
  try {
    if (req.method === 'GET') return await handleVerify(req);
    if (req.method === 'POST') return await handleIncoming(req);
    return plain('method not allowed', 405);
  } catch (err) {
    console.error('[wa-webhook] unhandled:', err);
    // Meta espera 200 — responder 200 igual para no generar reintentos.
    return req.method === 'GET' ? plain('error', 500) : json({ ok: true });
  }
});
