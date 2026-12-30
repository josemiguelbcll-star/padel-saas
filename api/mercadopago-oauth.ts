import { createClient } from '@supabase/supabase-js';
import { leerStateMp } from './_lib/mpOauthState.js';

// Vercel serverless function (Node.js runtime)
export default async function handler(req: any, res: any) {
  const { code, state, error: mpError } = req.query;

  // Si no hay state, no podemos saber a dónde redirigir. Fallback al home.
  if (!state) {
    return res.status(400).send('Falta el parámetro de estado (state)');
  }

  const stateValido = process.env.MP_CLIENT_SECRET
    ? leerStateMp(String(state), process.env.MP_CLIENT_SECRET)
    : null;
  if (!stateValido) {
    return res.status(400).send('El enlace de conexión no es válido o venció. Volvé a MatchGo y tocá Conectar otra vez.');
  }
  const clubId = stateValido.club_id;
  const origin = stateValido.origin;

  if (mpError || !code) {
    console.error('[mercadopago-oauth] Error en callback de Mercado Pago:', mpError);
    return res.redirect(`${origin}/app/configuracion/perfil-publico?mp_connection=error&error_reason=${encodeURIComponent(mpError || 'no_code')}`);
  }

  try {
    const clientId = process.env.MP_CLIENT_ID;
    const clientSecret = process.env.MP_CLIENT_SECRET;
    const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
    const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

    if (!clientId || !clientSecret || !supabaseUrl || !supabaseServiceKey) {
      console.error('[mercadopago-oauth] Falta configuración de entorno en el servidor');
      return res.redirect(`${origin}/app/configuracion/perfil-publico?mp_connection=error&error_reason=server_configuration_error`);
    }

    const protocol = req.headers.host.includes('localhost') ? 'http' : 'https';
    const redirectUri = `${protocol}://${req.headers.host}/api/mercadopago-oauth`;

    // Intercambiar el código por tokens en Mercado Pago
    const tokenResponse = await fetch('https://api.mercadopago.com/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Authorization': `Bearer ${clientSecret}`,
      },
      body: new URLSearchParams({
        client_secret: clientSecret,
        client_id: clientId,
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: redirectUri,
      }).toString(),
    });

    if (!tokenResponse.ok) {
      const errorText = await tokenResponse.text();
      console.error('[mercadopago-oauth] Error intercambiando token en Mercado Pago:', errorText);
      return res.redirect(`${origin}/app/configuracion/perfil-publico?mp_connection=error&error_reason=token_exchange_failed`);
    }

    const tokenData = await tokenResponse.json();
    const { access_token, public_key, refresh_token, expires_in } = tokenData;

    if (!access_token) {
      console.error('[mercadopago-oauth] Respuesta de token sin access_token:', tokenData);
      return res.redirect(`${origin}/app/configuracion/perfil-publico?mp_connection=error&error_reason=invalid_token_response`);
    }

    // Inicializar cliente de Supabase con Service Role para saltar RLS
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Intentar traer el perfil del usuario para obtener el nombre del titular y datos de la cuenta
    let titularNombre = '';
    try {
      const userResponse = await fetch('https://api.mercadolibre.com/users/me', {
        headers: {
          'Authorization': `Bearer ${access_token}`,
        },
      });
      if (userResponse.ok) {
        const userData = await userResponse.json();
        const fname = userData.first_name || '';
        const lname = userData.last_name || '';
        const email = userData.email || '';
        const nickname = userData.nickname || '';
        const nameParts = `${fname} ${lname}`.trim();
        const details = [nickname, email].filter(Boolean).join(' - ');
        if (nameParts && details) {
          titularNombre = `${nameParts} (${details})`;
        } else {
          titularNombre = nameParts || details || 'Usuario de Mercado Pago';
        }
      } else {
        console.error('[mercadopago-oauth] Error al obtener info del usuario:', await userResponse.text());
      }
    } catch (userErr) {
      console.error('[mercadopago-oauth] Excepción al traer info del usuario:', userErr);
    }

    // Buscar si ya existe configuración de CBU y alias para preservarlos en el upsert
    let existingCbu = null;
    let existingAlias = null;
    try {
      const { data: existingConfig } = await supabase
        .from('club_mercadopago_config')
        .select('cbu, alias')
        .eq('club_id', Number(clubId))
        .maybeSingle();
      if (existingConfig) {
        existingCbu = existingConfig.cbu;
        existingAlias = existingConfig.alias;
      }
    } catch (dbErr) {
      console.error('[mercadopago-oauth] Error al consultar config existente:', dbErr);
    }

    // 1. Guardar credenciales y datos del titular en tabla privada
    const { error: upsertError } = await supabase
      .from('club_mercadopago_config')
      .upsert({
        club_id: Number(clubId),
        access_token: access_token,
        public_key: public_key || null,
        titular_nombre: titularNombre || null,
        cbu: existingCbu,
        alias: existingAlias,
        refresh_token: refresh_token || null,
        token_expira_en: expires_in
          ? new Date(Date.now() + Number(expires_in) * 1000).toISOString()
          : null,
      });

    if (upsertError) {
      console.error('[mercadopago-oauth] Error al guardar config en Supabase:', upsertError);
      return res.redirect(`${origin}/app/configuracion/perfil-publico?mp_connection=error&error_reason=db_save_failed`);
    }

    // 2. Traer config actual del club para no pisar otros campos
    const { data: clubData, error: clubFetchError } = await supabase
      .from('clubes')
      .select('config')
      .eq('id', Number(clubId))
      .single();

    if (clubFetchError) {
      console.error('[mercadopago-oauth] Error al buscar club en Supabase:', clubFetchError);
      return res.redirect(`${origin}/app/configuracion/perfil-publico?mp_connection=error&error_reason=club_fetch_failed`);
    }

    const newConfig = {
      ...(clubData?.config as any || {}),
      mercadopago: {
        conectado: true,
      },
    };

    // 3. Actualizar la config del club
    const { error: clubUpdateError } = await supabase
      .from('clubes')
      .update({ config: newConfig })
      .eq('id', Number(clubId));

    if (clubUpdateError) {
      console.error('[mercadopago-oauth] Error al actualizar config de club:', clubUpdateError);
      return res.redirect(`${origin}/app/configuracion/perfil-publico?mp_connection=error&error_reason=club_update_failed`);
    }

    // Éxito: Redirigir al perfil público
    return res.redirect(`${origin}/app/configuracion/perfil-publico?mp_connection=success`);
  } catch (error: any) {
    console.error('[mercadopago-oauth] Error inesperado:', error);
    return res.redirect(`${origin}/app/configuracion/perfil-publico?mp_connection=error&error_reason=unexpected_error`);
  }
}
