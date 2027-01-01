import './player.css';
import './noche/noche.css';
import { useEffect, useState, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { PlayerSessionProvider, usePlayerSession } from './auth/PlayerSessionProvider';
import { PlayerLoginPage } from './auth/PlayerLoginPage';
import { PlayerOnboarding } from './auth/PlayerOnboarding';
import { ClubProfilePage } from '@/features/landing';
import { initNotificationsService } from '@/lib/notifications';
import { supabase } from '@/lib/supabase';
import { Capacitor } from '@capacitor/core';
import { usePlayerProfile } from './hooks/usePlayerProfile';
import { useNotificaciones } from './hooks/useNotificaciones';
import { usePendientes } from './noche/hooks/usePendientes';
import { BarraInferior, BarraSuperior, Icono, Logo, type Seccion } from './noche/ui';
import { InicioPantalla } from './noche/pantallas/InicioPantalla';
import { ReservarPantalla } from './noche/pantallas/ReservarPantalla';
import { PagarPantalla } from './noche/pantallas/PagarPantalla';
import { ArmarPantalla } from './noche/pantallas/ArmarPantalla';
import { CLAVE_INVITACION, InvitacionPantalla } from './noche/pantallas/InvitacionPantalla';
import { PartidosPantalla } from './noche/pantallas/PartidosPantalla';
import { AbiertosPantalla } from './noche/pantallas/AbiertosPantalla';
import { AvisosPantalla } from './noche/pantallas/AvisosPantalla';
import { PerfilPantalla } from './noche/pantallas/PerfilPantalla';

/** Links viejos (?tab=…) que siguen dando vueltas en avisos y mails. */
const RUTA_DE_TAB: Record<string, string> = {
  home: '/player', reservar: '/player/reservar', jugar: '/player/abiertos', partidos: '/player/partidos', perfil: '/player/perfil',
};

function Marco({ children }: { children: ReactNode }) {
  return <div className="mgn-marco"><div className="mgn">{children}</div></div>;
}

/** Login y alta. En computadora suma la foto al costado. */
function Ingreso({ children }: { children: ReactNode }) {
  return (
    <div className="mg-player-shell mgn-ingreso">
      <aside className="relative hidden overflow-hidden md:block" style={{ color: '#f4f7ff' }}>
        <img src="/assets/noche/espera.webp" alt="" className="absolute inset-0 h-full w-full object-cover" style={{ objectPosition: '50% 40%' }} />
        <div className="absolute inset-0" style={{ background: 'linear-gradient(180deg, rgba(7,18,46,.6) 0%, rgba(7,18,46,.1) 40%, rgba(7,18,46,.92) 100%)' }} />
        <div className="mgn-ingreso-texto absolute inset-x-10 bottom-12">
          <p className="mgn-titulo max-w-[460px] text-[38px] leading-[1.12] lg:text-[48px]">Reservá la cancha y armá el equipo.</p>
        </div>
      </aside>
      <div className="mg-player">{children}</div>
    </div>
  );
}

function PlayerAppContent() {
  const { phase, login, completeOnboarding } = usePlayerSession();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [ingresar, setIngresar] = useState(false);
  const enInvitacion = pathname.startsWith('/player/invitacion/');

  // Volvió de crear la cuenta: retoma la invitación que estaba mirando.
  useEffect(() => {
    if (phase !== 'app' || enInvitacion) return;
    const token = localStorage.getItem(CLAVE_INVITACION);
    if (!token) return;
    localStorage.removeItem(CLAVE_INVITACION);
    navigate(`/player/invitacion/${token}`, { replace: true });
  }, [phase, enInvitacion, navigate]);

  if (phase === 'loading') {
    return (
      <Marco>
        <div className="flex flex-1 flex-col items-center justify-center gap-4" role="status" aria-label="Cargando"><Logo /></div>
      </Marco>
    );
  }
  // La invitación se ve sin cuenta: recién se pide al aceptar.
  if (enInvitacion && (phase === 'app' || !ingresar)) {
    return (
      <Marco>
        <Routes><Route path="invitacion/:token" element={<InvitacionPantalla conSesion={phase === 'app'} onIngresar={() => setIngresar(true)} />} /></Routes>
      </Marco>
    );
  }
  if (phase === 'auth') {
    return <Ingreso><PlayerLoginPage onLogin={login} /></Ingreso>;
  }
  if (phase === 'onboarding') {
    return <Ingreso><PlayerOnboarding onComplete={completeOnboarding} /></Ingreso>;
  }
  return <Marco><AppConSesion /></Marco>;
}

function AppConSesion() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { logout, isClubAdmin, clubNombre } = usePlayerSession();
  const { unreadCount } = useNotificaciones();
  const { profile } = usePlayerProfile();
  const pendientes = usePendientes();
  const [notification, setNotification] = useState<string | null>(null);
  const reload = () => { void queryClient.invalidateQueries({ queryKey: ['my-reservas'] }); };

  const [searchParams, setSearchParams] = useSearchParams();
  const paymentStatus = searchParams.get('payment_status') || searchParams.get('status') || searchParams.get('collection_status');
  const reservaId = searchParams.get('reserva_id') || searchParams.get('external_reference');
  const paymentId = searchParams.get('payment_id') || searchParams.get('collection_id');

  useEffect(() => {
    if (paymentStatus === 'approved' && reservaId && paymentId) {
      setNotification('Confirmando tu pago de seña en Mercado Pago...');
      let confirmado = false;
      void (async () => {
        try {
          const apiUrl = Capacitor.isNativePlatform()
            ? 'https://matchgo.com.ar/api/confirm-payment'
            : '/api/confirm-payment';
          const response = await fetch(apiUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reserva_id: Number(reservaId),
              payment_id: paymentId,
            }),
          });
          const data = await response.json();
          if (data.success) {
            setNotification(data.message || 'Seña acreditada. Tu turno está confirmado.');
            reload();
            confirmado = true;
          } else {
            setNotification(data.message || data.error || 'El pago sigue pendiente de verificación.');
          }
        } catch (err) {
          console.error('[PlayerApp] Error al confirmar pago:', err);
          setNotification('El pago fue realizado, pero no pudimos sincronizarlo en tiempo real. El club lo verificará manualmente.');
        } finally {
          const newParams = new URLSearchParams(searchParams);
          newParams.delete('payment_status');
          newParams.delete('status');
          newParams.delete('reserva_id');
          newParams.delete('external_reference');
          newParams.delete('payment_id');
          newParams.delete('collection_id');
          newParams.delete('collection_status');
          newParams.delete('preference_id');
          newParams.delete('site_id');
          newParams.delete('processing_mode');
          newParams.delete('merchant_account_id');
          // Con la seña acreditada, lo que sigue es armar el equipo.
          if (confirmado) navigate(`/player/armar/${reservaId}`, { replace: true });
          else setSearchParams(newParams, { replace: true });
        }
      })();
    } else if (paymentStatus && paymentStatus !== 'approved') {
      setNotification(paymentStatus === 'pending'
        ? 'Mercado Pago informó que el pago sigue pendiente. La reserva se actualizará cuando llegue la confirmación.'
        : 'El pago con Mercado Pago no se pudo completar o fue rechazado. Podés intentar de nuevo.');
      reload();
      const newParams = new URLSearchParams(searchParams);
      newParams.delete('payment_status');
      newParams.delete('status');
      newParams.delete('reserva_id');
      newParams.delete('external_reference');
      newParams.delete('payment_id');
      setSearchParams(newParams, { replace: true });
    } else if (paymentStatus === 'approved' && reservaId && !paymentId) {
      setNotification('Mercado Pago aprobó el pago. Estamos esperando la confirmación del servidor.');
      reload();
    }
  }, [paymentStatus, reservaId, paymentId]);

  useEffect(() => {
    if (!notification) return;
    const timeout = window.setTimeout(() => setNotification(null), 5000);
    return () => window.clearTimeout(timeout);
  }, [notification]);

  useEffect(() => {
    void (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (session?.user) {
          const { data: jugadorApp } = await supabase
            .from('jugadores_app')
            .select('id')
            .eq('auth_user_id', session.user.id)
            .maybeSingle();

          await initNotificationsService(session.user.id, jugadorApp?.id);
        }
      } catch (err) {
        console.warn('[PlayerApp] Error inicializando servicio de notificaciones:', err);
      }
    })();
  }, []);

  const tab = searchParams.get('tab');
  if (tab) return <Navigate to={RUTA_DE_TAB[tab] ?? '/player'} replace />;

  const ruta = pathname.replace(/^\/player\/?/, '').replace(/\/+$/, '');
  const activa: Seccion | null = ruta === '' ? 'inicio'
    : ruta === 'partidos' || ruta === 'abiertos' ? 'partidos'
    : ruta === 'avisos' ? 'avisos' : ruta === 'perfil' ? 'perfil' : null;

  const sinLeer = activa === 'avisos' ? 0 : Math.max(unreadCount, pendientes.length);

  return (
    <>
      <BarraSuperior activa={activa} avisos={sinLeer} nombre={profile.nombre} foto={profile.avatar_url} />
      {notification && (
        <div role="status" className="absolute inset-x-4 top-4 z-50 mx-auto flex max-w-[560px] items-center gap-3 rounded-2xl bg-noche-texto px-4 py-3 text-[15px] font-semibold text-noche-fondo" style={{ marginTop: 'env(safe-area-inset-top)' }}>
          <span className="flex-1">{notification}</span>
          <button type="button" aria-label="Cerrar" onClick={() => setNotification(null)} className="flex h-9 w-9 items-center justify-center"><Icono n="cruz" size={18} /></button>
        </div>
      )}
      <Routes>
        <Route index element={<InicioPantalla />} />
        <Route path="reservar" element={<ReservarPantalla />} />
        <Route path="pagar" element={<PagarPantalla />} />
        <Route path="club/:slug" element={<ClubDesdeLaApp />} />
        <Route path="armar/:id" element={<ArmarPantalla />} />
        <Route path="partidos" element={<PartidosPantalla />} />
        <Route path="abiertos" element={<AbiertosPantalla />} />
        <Route path="avisos" element={<AvisosPantalla pendientes={pendientes} />} />
        <Route path="perfil" element={<PerfilPantalla esAdmin={isClubAdmin} clubNombre={clubNombre} onSalir={() => { navigate('/player'); void logout(); }} />} />
        <Route path="jugar" element={<Navigate to="/player/abiertos" replace />} />
        <Route path="*" element={<Navigate to="/player" replace />} />
      </Routes>
      {activa && <BarraInferior activa={activa} avisos={sinLeer} />}
    </>
  );
}

/** Ficha pública del club; el turno elegido sigue en la pantalla de pago. */
function ClubDesdeLaApp() {
  const { slug = '' } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  return (
    <div className="mgn-desliza flex-1 bg-white text-slate-900" style={{ colorScheme: 'light' }}>
      <ClubProfilePage
        slugProp={slug}
        initialFechaProp={params.get('fecha') ?? undefined}
        onBack={() => navigate(-1)}
        onElegirTurno={(fecha, t) => navigate(`/player/pagar?club=${slug}&fecha=${fecha}&hora=${t.hora_inicio}&cancha=${t.cancha_id}&dur=${t.duracion_min}`)}
      />
    </div>
  );
}

export function PlayerApp() {
  return (
    <PlayerSessionProvider>
      <PlayerAppContent />
    </PlayerSessionProvider>
  );
}
