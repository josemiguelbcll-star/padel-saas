import { createClient } from '@supabase/supabase-js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { verificarYRegistrarPagoMercadoPago } from './_lib/processMercadoPagoPayment.js';

const env = (globalThis as typeof globalThis & {
  process: { env: Record<string, string | undefined> };
}).process.env;

function extractPaymentId(req: any): string {
  const body = req.body ?? {};
  const query = req.query ?? {};
  const candidates = [
    body?.data?.id,
    body?.id,
    query?.id,
    query?.['data.id'],
    query?.data?.id,
  ];
  const topic = String(body?.type ?? body?.action ?? query?.topic ?? query?.type ?? '');
  if (topic && !topic.toLowerCase().includes('payment')) {
    return '';
  }
  for (const candidate of candidates) {
    if (candidate != null && String(candidate).trim() !== '') {
      return String(candidate);
    }
  }
  return '';
}

// Valida la firma x-signature de Mercado Pago (HMAC-SHA256).
// Manifest: id:<data.id>;request-id:<x-request-id>;ts:<ts>;
// Solo se exige si MP_WEBHOOK_SECRET está configurado; si no, se omite
// (la verificación real del pago se hace re-consultando la API de MP).
function firmaWebhookValida(req: any, dataId: string, secret: string): boolean {
  const signature = String(req.headers['x-signature'] ?? '');
  const requestId = String(req.headers['x-request-id'] ?? '');
  if (!signature || !requestId) return false;

  const parts = Object.fromEntries(
    signature.split(',').map((p: string) => {
      const [k, v] = p.trim().split('=');
      return [k, v];
    }),
  );
  if (!parts.ts || !parts.v1) return false;

  // MP pide data.id en minúsculas dentro del manifest si es alfanumérico.
  const manifest = `id:${dataId.toLowerCase()};request-id:${requestId};ts:${parts.ts};`;
  const esperado = createHmac('sha256', secret).update(manifest).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(esperado), Buffer.from(String(parts.v1)));
  } catch {
    return false;
  }
}

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const paymentId = extractPaymentId(req);
  const clubId = Number(req.query?.club_id ?? req.body?.club_id);
  if (!paymentId) {
    return res.status(200).json({ received: true, ignored: true });
  }
  if (!Number.isSafeInteger(clubId) || clubId <= 0) {
    return res.status(400).json({ error: 'Falta el identificador de club.' });
  }

  const supabaseUrl = env.VITE_SUPABASE_URL || env.SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: 'Configuración del servidor incompleta.' });
  }

  const supabase = createClient(supabaseUrl, serviceKey);

  // Registrar el evento crudo (auditoría). x_request_id único → los reintentos
  // de MP con el mismo request id se responden 200 sin reprocesar, salvo que el
  // intento anterior haya fallado (procesado = false): ahí se vuelve a intentar.
  // Registrar el pago dos veces no es posible: es idempotente por payment id.
  const webhookSecret = env.MP_WEBHOOK_SECRET;
  const firmaValida = webhookSecret
    ? firmaWebhookValida(req, paymentId, webhookSecret)
    : null;
  const xRequestId = req.headers['x-request-id'] ? String(req.headers['x-request-id']) : null;
  const tipo = String(req.body?.type ?? req.body?.action ?? req.query?.topic ?? req.query?.type ?? 'payment');

  let eventoId: number | null = null;
  try {
    const { data: evento, error: eventoError } = await supabase
      .from('mp_webhook_eventos')
      .insert({
        x_request_id: xRequestId,
        tipo,
        data_id: paymentId,
        firma_valida: firmaValida,
        payload: { query: req.query ?? {}, body: req.body ?? {} },
      })
      .select('id')
      .single();
    if (eventoError) {
      // Duplicado por x_request_id u otro conflicto: MP está reintentando.
      if (eventoError.code === '23505') {
        const { data: previo } = await supabase
          .from('mp_webhook_eventos')
          .select('id, procesado')
          .eq('x_request_id', xRequestId)
          .maybeSingle();
        if (previo?.procesado) {
          return res.status(200).json({ received: true, duplicate: true });
        }
        eventoId = previo?.id ?? null;
      } else {
        console.warn('[mercadopago-webhook] No se pudo registrar el evento:', eventoError.message);
      }
    } else {
      eventoId = evento?.id ?? null;
    }
  } catch (logError) {
    console.warn('[mercadopago-webhook] Error registrando evento:', logError);
  }

  if (webhookSecret && firmaValida === false) {
    return res.status(401).json({ error: 'Firma de webhook inválida.' });
  }

  try {
    const { data: config, error: configError } = await supabase
      .from('club_mercadopago_config')
      .select('access_token')
      .eq('club_id', clubId)
      .single();
    if (configError || !config?.access_token) {
      return res.status(404).json({ error: 'No se encontró la integración de Mercado Pago del club.' });
    }

    const paymentResponse = await fetch(
      `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
      { headers: { Authorization: `Bearer ${config.access_token}` } },
    );
    if (!paymentResponse.ok) {
      return res.status(502).json({ error: 'No se pudo consultar el pago en Mercado Pago.' });
    }

    const payment = await paymentResponse.json() as { status: string; external_reference?: string };
    if (payment.status !== 'approved') {
      return res.status(200).json({ received: true, status: payment.status });
    }
    const reservaId = Number(payment.external_reference);
    if (!Number.isSafeInteger(reservaId) || reservaId <= 0) {
      return res.status(200).json({ received: true, ignored: true });
    }

    const { data: reserva } = await supabase
      .from('reservas')
      .select('id')
      .eq('id', reservaId)
      .eq('club_id', clubId)
      .maybeSingle();
    if (!reserva) return res.status(200).json({ received: true, ignored: true });

    const result = await verificarYRegistrarPagoMercadoPago(
      reservaId,
      paymentId,
      env.APP_URL || 'https://matchogo.vercel.app',
    );

    if (eventoId != null) {
      await supabase.from('mp_webhook_eventos').update({ procesado: true }).eq('id', eventoId);
    }
    return res.status(200).json({ received: true, ...result });
  } catch (error) {
    console.error('[mercadopago-webhook] Error procesando el pago:', error);
    return res.status(500).json({ error: error instanceof Error ? error.message : 'Error inesperado.' });
  }
}
