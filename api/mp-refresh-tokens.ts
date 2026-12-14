import { createClient } from '@supabase/supabase-js';

// Renueva los access_token de Mercado Pago de los clubes antes de que venzan.
// Pensado para correr a diario vía Vercel Cron (GET) o manual (POST).
// Si MP_WEBHOOK_SECRET/CRON_SECRET está configurado se exige el header
// Authorization: Bearer <CRON_SECRET> en requests externos.

const env = (globalThis as typeof globalThis & {
  process: { env: Record<string, string | undefined> };
}).process.env;

const MARGEN_RENOVACION_MS = 7 * 24 * 60 * 60 * 1000; // renovar si vence en < 7 días

export default async function handler(req: any, res: any) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Método no permitido' });
  }

  const cronSecret = env.CRON_SECRET;
  if (cronSecret) {
    const auth = String(req.headers.authorization ?? '');
    if (auth !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: 'No autorizado.' });
    }
  }

  const clientId = env.MP_CLIENT_ID;
  const clientSecret = env.MP_CLIENT_SECRET;
  const supabaseUrl = env.VITE_SUPABASE_URL || env.SUPABASE_URL;
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!clientId || !clientSecret || !supabaseUrl || !serviceKey) {
    return res.status(500).json({ error: 'Configuración del servidor incompleta.' });
  }

  const supabase = createClient(supabaseUrl, serviceKey);
  const limite = new Date(Date.now() + MARGEN_RENOVACION_MS).toISOString();

  // Tokens que vencen pronto o cuya expiración se desconoce pero tienen refresh_token
  // (conexiones hechas antes de guardar expires_in).
  const { data: configs, error } = await supabase
    .from('club_mercadopago_config')
    .select('club_id, access_token, refresh_token, token_expira_en')
    .not('refresh_token', 'is', null)
    .or(`token_expira_en.is.null,token_expira_en.lt.${limite}`);

  if (error) {
    console.error('[mp-refresh-tokens] Error consultando configs:', error);
    return res.status(500).json({ error: 'No se pudieron consultar las configuraciones.' });
  }

  const resultados: Array<{ club_id: number; ok: boolean; detalle?: string }> = [];

  for (const config of configs ?? []) {
    try {
      const tokenResponse = await fetch('https://api.mercadopago.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'refresh_token',
          refresh_token: String(config.refresh_token),
        }).toString(),
      });

      if (!tokenResponse.ok) {
        const detail = await tokenResponse.text();
        console.error(`[mp-refresh-tokens] Club ${config.club_id}: MP rechazó el refresh:`, detail);
        // Marcar el club como "sin cobro online" para que la app deje de ofrecer MP.
        const { data: club } = await supabase
          .from('clubes')
          .select('config')
          .eq('id', Number(config.club_id))
          .single();
        const clubConfig = { ...((club?.config as Record<string, unknown>) ?? {}) };
        clubConfig.mercadopago = { ...(clubConfig.mercadopago as object ?? {}), conectado: false };
        await supabase.from('clubes').update({ config: clubConfig }).eq('id', Number(config.club_id));
        resultados.push({ club_id: Number(config.club_id), ok: false, detalle: 'refresh_rechazado' });
        continue;
      }

      const tokenData = await tokenResponse.json() as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
      };
      if (!tokenData.access_token) {
        resultados.push({ club_id: Number(config.club_id), ok: false, detalle: 'respuesta_sin_token' });
        continue;
      }

      const { error: updateError } = await supabase
        .from('club_mercadopago_config')
        .update({
          access_token: tokenData.access_token,
          refresh_token: tokenData.refresh_token || config.refresh_token,
          token_expira_en: tokenData.expires_in
            ? new Date(Date.now() + Number(tokenData.expires_in) * 1000).toISOString()
            : null,
        })
        .eq('club_id', Number(config.club_id));

      if (updateError) {
        console.error(`[mp-refresh-tokens] Club ${config.club_id}: error guardando tokens:`, updateError);
        resultados.push({ club_id: Number(config.club_id), ok: false, detalle: 'error_guardado' });
      } else {
        resultados.push({ club_id: Number(config.club_id), ok: true });
      }
    } catch (err) {
      console.error(`[mp-refresh-tokens] Club ${config.club_id}: excepción:`, err);
      resultados.push({ club_id: Number(config.club_id), ok: false, detalle: 'excepcion' });
    }
  }

  return res.status(200).json({ renovados: resultados.filter((r) => r.ok).length, total: resultados.length, resultados });
}
