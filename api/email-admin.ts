import { createClient } from '@supabase/supabase-js';

// Panel de plataforma: estado de la integración de email (Resend)
// y envío de correo de prueba. Solo superadmin (plataforma_admins).

function cors(res: any) {
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

async function requirePlataformaAdmin(req: any, res: any) {
  const accessToken = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!accessToken) {
    res.status(401).json({ error: 'Sesión requerida.' });
    return null;
  }

  const supabaseUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    res.status(500).json({ error: 'Configuración del servidor incompleta.' });
    return null;
  }

  const admin = createClient(supabaseUrl, serviceKey);
  const { data: { user }, error: authError } = await admin.auth.getUser(accessToken);
  if (authError || !user) {
    res.status(401).json({ error: 'Sesión inválida.' });
    return null;
  }

  const { data: esAdmin } = await admin
    .from('plataforma_admins')
    .select('id')
    .eq('id', user.id)
    .eq('activo', true)
    .maybeSingle();
  if (!esAdmin) {
    res.status(403).json({ error: 'Solo superadmin de plataforma.' });
    return null;
  }
  return user;
}

export default async function handler(req: any, res: any) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  const resendKey = process.env.RESEND_API_KEY;
  const fromEmail = process.env.RESEND_FROM_EMAIL || 'onboarding@resend.dev';

  if (req.method === 'GET') {
    const user = await requirePlataformaAdmin(req, res);
    if (!user) return;
    return res.status(200).json({
      resend_configurado: Boolean(resendKey),
      from_email: fromEmail,
      supabase_configurado: Boolean(
        (process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL) &&
        process.env.SUPABASE_SERVICE_ROLE_KEY,
      ),
    });
  }

  if (req.method === 'POST') {
    const user = await requirePlataformaAdmin(req, res);
    if (!user) return;

    const to = String(req.body?.to ?? '').trim();
    if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
      return res.status(400).json({ error: 'Email de destino inválido.' });
    }
    if (!resendKey) {
      return res.status(500).json({
        error: 'RESEND_API_KEY no está configurada en las variables de entorno de Vercel.',
      });
    }

    try {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: `MatchGo <${fromEmail}>`,
          to: [to],
          subject: 'Prueba de email — MatchGo',
          html: `
            <div style="font-family: Helvetica, Arial, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
              <h2 style="color: #059669;">MatchGo — Email de prueba</h2>
              <p>Si estás leyendo esto, la integración con Resend está funcionando correctamente.</p>
              <p style="color: #64748b; font-size: 13px;">
                Este correo fue enviado desde el panel de plataforma para verificar la configuración.
              </p>
            </div>
          `,
        }),
      });

      if (!response.ok) {
        const detail = await response.text();
        return res.status(502).json({
          error: `Resend rechazó el envío: ${detail}`,
        });
      }

      const data = (await response.json()) as { id?: string };
      return res.status(200).json({ success: true, emailId: data.id });
    } catch (error) {
      console.error('[email-admin] Error enviando prueba:', error);
      return res.status(500).json({ error: 'Error inesperado al enviar el correo.' });
    }
  }

  return res.status(405).json({ error: 'Método no permitido' });
}
