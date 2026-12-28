import type { ReactNode } from 'react';
import { lazy, Suspense, useEffect } from 'react';
import { Navigate, Routes, Route, useNavigate } from 'react-router-dom';
import { supabase } from '@/lib/supabase';
import { LoginPage, ResetPasswordPage } from '@/features/auth';
import { ProtectedRoute } from '@/features/auth/ProtectedRoute';
import { useSession } from '@/features/auth/useSession';
import { AppShell } from '@/components/layout/AppShell';
import { LandingPage, ClubProfilePage, BuscarPage, PrivacidadPage } from '@/features/landing';
import { PlayerApp } from '@/features/player/PlayerApp';
import { DesafiosPrototype } from '@/features/desafios';
import { PlataformaProtectedRoute } from '@/features/plataforma/PlataformaProtectedRoute';
import { getPermiso } from '@/lib/permisos';

// Lazy-loaded pages
const DashboardPage = lazy(() => import('@/pages/DashboardPage').then((m) => ({ default: m.DashboardPage })));
const NotFoundPage = lazy(() => import('@/pages/NotFoundPage').then((m) => ({ default: m.NotFoundPage })));
const ReservasPage = lazy(() => import('@/features/reservas/ReservasPage').then((m) => ({ default: m.ReservasPage })));
const ReservasMatchgoPage = lazy(() => import('@/features/reservas/ReservasMatchgoPage').then((m) => ({ default: m.ReservasMatchgoPage })));
const TurnosFijosPage = lazy(() => import('@/features/turnos-fijos/TurnosFijosPage').then((m) => ({ default: m.TurnosFijosPage })));
const InventarioPage = lazy(() => import('@/features/inventario/InventarioPage').then((m) => ({ default: m.InventarioPage })));
const JugadoresPage = lazy(() => import('@/features/jugadores/JugadoresPage').then((m) => ({ default: m.JugadoresPage })));
const TorneosPage = lazy(() => import('@/features/torneos/TorneosPage').then((m) => ({ default: m.TorneosPage })));
const TorneoDetallePage = lazy(() => import('@/features/torneos/TorneoDetallePage').then((m) => ({ default: m.TorneoDetallePage })));
const TorneoPublicoPage = lazy(() => import('@/features/torneo-publico/TorneoPublicoPage').then((m) => ({ default: m.TorneoPublicoPage })));
const NoticiasPage = lazy(() => import('@/features/admin/pages/NoticiasPage').then((m) => ({ default: m.NoticiasPage })));
const BuffetPage = lazy(() => import('@/features/buffet/BuffetPage').then((m) => ({ default: m.BuffetPage })));
const CajaLayout = lazy(() => import('@/features/caja/CajaLayout').then((m) => ({ default: m.CajaLayout })));
const CajaPage = lazy(() => import('@/features/caja/CajaPage').then((m) => ({ default: m.CajaPage })));
const TransferenciasPage = lazy(() => import('@/features/caja/TransferenciasPage').then((m) => ({ default: m.TransferenciasPage })));
const ArqueosCajaPage = lazy(() => import('@/features/caja/ArqueosCajaPage').then((m) => ({ default: m.ArqueosCajaPage })));
const InformeTurnoPage = lazy(() => import('@/features/informes/InformeTurnoPage').then((m) => ({ default: m.InformeTurnoPage })));
const MovimientosCuentasPage = lazy(() => import('@/features/caja/MovimientosCuentasPage').then((m) => ({ default: m.MovimientosCuentasPage })));
const FinanzasPage = lazy(() => import('@/features/finanzas/FinanzasPage').then((m) => ({ default: m.FinanzasPage })));
const FlujoCajaPage = lazy(() => import('@/features/finanzas/flujo/FlujoCajaPage').then((m) => ({ default: m.FlujoCajaPage })));
const GastosPage = lazy(() => import('@/features/finanzas/GastosPage').then((m) => ({ default: m.GastosPage })));
const OtrosIngresosPage = lazy(() => import('@/features/finanzas/OtrosIngresosPage').then((m) => ({ default: m.OtrosIngresosPage })));
const CuentasPorPagarPage = lazy(() => import('@/features/finanzas/CuentasPorPagarPage').then((m) => ({ default: m.CuentasPorPagarPage })));
const AnulacionesPage = lazy(() => import('@/features/finanzas/AnulacionesPage').then((m) => ({ default: m.AnulacionesPage })));
const PlataformaPage = lazy(() => import('@/features/plataforma/PlataformaPage').then((m) => ({ default: m.PlataformaPage })));

// Config layout & subpages
const ConfiguracionLayout = lazy(() => import('@/features/configuracion/ConfiguracionLayout').then((m) => ({ default: m.ConfiguracionLayout })));
const MarcaPage = lazy(() => import('@/features/configuracion/marca/MarcaPage').then((m) => ({ default: m.MarcaPage })));
const UsuariosPage = lazy(() => import('@/features/configuracion/usuarios/UsuariosPage').then((m) => ({ default: m.UsuariosPage })));
const CanchasPage = lazy(() => import('@/features/configuracion/canchas/CanchasPage').then((m) => ({ default: m.CanchasPage })));
const HorariosPage = lazy(() => import('@/features/configuracion/horarios/HorariosPage').then((m) => ({ default: m.HorariosPage })));
const TarifasConfigPage = lazy(() => import('@/features/configuracion/tarifas/TarifasConfigPage').then((m) => ({ default: m.TarifasConfigPage })));
const ProfesoresPage = lazy(() => import('@/features/configuracion/profesores/ProfesoresPage').then((m) => ({ default: m.ProfesoresPage })));
const ClasesPage = lazy(() => import('@/features/configuracion/clases/ClasesPage').then((m) => ({ default: m.ClasesPage })));
const ProductosPage = lazy(() => import('@/features/configuracion/productos/ProductosPage').then((m) => ({ default: m.ProductosPage })));
const ProveedoresPage = lazy(() => import('@/features/configuracion/proveedores/ProveedoresPage').then((m) => ({ default: m.ProveedoresPage })));
const UnidadesPage = lazy(() => import('@/features/configuracion/finanzas/UnidadesPage').then((m) => ({ default: m.UnidadesPage })));
const CategoriasGastoPage = lazy(() => import('@/features/configuracion/finanzas/CategoriasGastoPage').then((m) => ({ default: m.CategoriasGastoPage })));
const TesoreriaPage = lazy(() => import('@/features/configuracion/tesoreria/TesoreriaPage').then((m) => ({ default: m.TesoreriaPage })));
const PerfilPublicoPage = lazy(() => import('@/features/configuracion/perfil-publico/PerfilPublicoPage').then((m) => ({ default: m.PerfilPublicoPage })));
const MensajeriaPage = lazy(() => import('@/features/configuracion/mensajeria/MensajeriaPage').then((m) => ({ default: m.MensajeriaPage })));

import { Capacitor } from '@capacitor/core';
import { App as CapApp } from '@capacitor/app';
import { Browser } from '@capacitor/browser';

export function App() {
  const navigate = useNavigate();
  // En la app nativa (Capacitor) arrancamos directo en el módulo de jugador:
  // la landing pública es sólo para la web.
  const esAppNativa = Capacitor.isNativePlatform();

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;

    const handleAppUrl = async (data: { url: string }) => {
      try {
        await Browser.close().catch(() => {});

        const rawUrl = data.url;
        let accessToken: string | null = null;
        let refreshToken: string | null = null;

        if (rawUrl.includes('#')) {
          const hashStr = rawUrl.substring(rawUrl.indexOf('#') + 1);
          const hashParams = new URLSearchParams(hashStr);
          accessToken = hashParams.get('access_token');
          refreshToken = hashParams.get('refresh_token');
        }

        if (!accessToken && rawUrl.includes('?')) {
          const queryStr = rawUrl.substring(rawUrl.indexOf('?') + 1);
          const queryParams = new URLSearchParams(queryStr);
          accessToken = queryParams.get('access_token');
          refreshToken = queryParams.get('refresh_token');
        }

        if (accessToken && refreshToken) {
          const { error } = await supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          });
          if (!error) {
            navigate('/player', { replace: true });
          }
        } else if (rawUrl.includes('code=')) {
          const queryStr = rawUrl.substring(rawUrl.indexOf('?') + 1);
          const queryParams = new URLSearchParams(queryStr);
          const code = queryParams.get('code');
          if (code) {
            await supabase.auth.exchangeCodeForSession(code);
            navigate('/player', { replace: true });
          }
        }
      } catch (err) {
        console.warn('[DeepLink] Error handling URL open:', err);
      }
    };

    const listenerPromise = CapApp.addListener('appUrlOpen', handleAppUrl);
    return () => {
      void listenerPromise.then(l => l.remove()).catch(() => {});
    };
  }, [navigate]);

  useEffect(() => {
    // Si la URL contiene el hash o query de recuperación generado por Supabase Auth
    const hash = window.location.hash;
    const search = window.location.search;
    const isRecovery = hash.includes('type=recovery') || search.includes('type=recovery');

    if (isRecovery && window.location.pathname !== '/reset-password') {
      navigate(`/reset-password${search}${hash}`, { replace: true });
      return;
    }

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event) => {
      if (event === 'PASSWORD_RECOVERY' && window.location.pathname !== '/reset-password') {
        navigate('/reset-password', { replace: true });
      }
    });

    return () => {
      subscription.unsubscribe();
    };
  }, [navigate]);

  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center text-sm text-muted-foreground">
          Cargando…
        </div>
      }
    >
      <Routes>
        <Route
          path="/"
          element={esAppNativa ? <Navigate to="/player" replace /> : <LandingPage />}
        />
        <Route path="/buscar" element={<BuscarPage />} />
        <Route path="/privacidad" element={<PrivacidadPage />} />
        <Route path="/club/:slug" element={<ClubProfilePage />} />
        <Route path="/torneo/:token" element={<TorneoPublicoPage />} />
        <Route path="/prototipo/desafios" element={<DesafiosPrototype />} />
        <Route path="/player/*" element={<PlayerApp />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />


        {/* Panel de plataforma (superadmin del SaaS). Va FUERA del
            ProtectedRoute del club: el superadmin no tiene club. Su
            propio guard (PlataformaProtectedRoute) requires
            plataformaAdmin !== null; si un admin de club entra por
            URL, lo redirige a "/". Si nadie tiene sesión, a "/login".
            Anti-loop: ProtectedRoute del club redirige el superadmin
            acá, este guard lo deja entrar. */}
        <Route
          path="/plataforma"
          element={
            <PlataformaProtectedRoute>
              <PlataformaPage />
            </PlataformaProtectedRoute>
          }
        />

        {/* Todo lo que cuelga de "/" está detrás de ProtectedRoute + AppShell.
            ProtectedRoute redirige a /login si no hay sesión y muestra
            pantallas dedicadas para NO_USUARIO_ROW y FETCH_FAILED.
            Si el caller es superadmin, redirige a /plataforma. */}
        <Route
          path="/app"
          element={
            <ProtectedRoute>
              <AppShell />
            </ProtectedRoute>
          }
        >
          <Route index element={<DashboardPage />} />

          <Route path="reservas" element={<ModuleRoute modulo="reservas"><ReservasPage /></ModuleRoute>} />
          <Route path="reservas-matchgo" element={<ModuleRoute modulo="reservas"><ReservasMatchgoPage /></ModuleRoute>} />
          <Route path="turnos-fijos" element={<ModuleRoute modulo="reservas"><TurnosFijosPage /></ModuleRoute>} />

          <Route path="inventario" element={<ModuleRoute modulos={['inventario', 'ordenes_compra']}><InventarioPage /></ModuleRoute>} />

          <Route path="jugadores" element={<ModuleRoute modulo="reservas"><JugadoresPage /></ModuleRoute>} />

          <Route path="torneos" element={<ModuleRoute modulo="torneos"><TorneosPage /></ModuleRoute>} />
          <Route path="torneos/:id" element={<ModuleRoute modulo="torneos"><TorneoDetallePage /></ModuleRoute>} />

          <Route path="noticias" element={<ModuleRoute modulo="noticias"><NoticiasPage /></ModuleRoute>} />

          <Route path="buffet" element={<ModuleRoute modulo="mostrador"><BuffetPage /></ModuleRoute>} />

          <Route path="caja" element={<ModuleRoute modulo="caja"><CajaLayout /></ModuleRoute>}>
            <Route index element={<Navigate to="/app/caja/efectivo" replace />} />
            <Route path="efectivo" element={<CajaPage />} />
            <Route path="transferencias" element={<TransferenciasPage />} />
            <Route path="arqueos" element={<ModuleRoute modulo="caja_arqueos"><ArqueosCajaPage /></ModuleRoute>} />
            <Route path="arqueo" element={<Navigate to="/app/caja/arqueos" replace />} />
            <Route path="movimientos-cuentas" element={<ModuleRoute modulo="caja_arqueos"><MovimientosCuentasPage /></ModuleRoute>} />
            <Route path="informe" element={<InformeTurnoPage />} />
          </Route>

          <Route path="finanzas" element={<ModuleRoute modulo="finanzas"><FinanzasPage /></ModuleRoute>} />
          <Route path="flujo-caja" element={<ModuleRoute modulo="finanzas"><FlujoCajaPage /></ModuleRoute>} />
          <Route path="gastos" element={<ModuleRoute modulo="finanzas"><GastosPage /></ModuleRoute>} />
          <Route path="otros-ingresos" element={<ModuleRoute modulo="finanzas"><OtrosIngresosPage /></ModuleRoute>} />
          <Route path="cxp" element={<ModuleRoute modulo="finanzas"><CuentasPorPagarPage /></ModuleRoute>} />
          <Route path="anulaciones" element={<ModuleRoute modulo="anulaciones"><AnulacionesPage /></ModuleRoute>} />

          <Route path="configuracion" element={<ModuleRoute modulo="configuracion"><ConfiguracionLayout /></ModuleRoute>}>
            <Route index element={<Navigate to="marca" replace />} />
            <Route path="marca" element={<MarcaPage />} />
            <Route path="usuarios" element={<UsuariosPage />} />
            <Route path="canchas" element={<CanchasPage />} />
            <Route path="horarios" element={<HorariosPage />} />
            <Route path="tarifas" element={<TarifasConfigPage />} />
            <Route path="profesores" element={<ProfesoresPage />} />
            <Route path="clases" element={<ClasesPage />} />
            <Route path="productos" element={<ProductosPage />} />
            <Route path="proveedores" element={<ProveedoresPage />} />
            <Route path="unidades" element={<UnidadesPage />} />
            <Route path="categorias-gasto" element={<CategoriasGastoPage />} />
            <Route path="cuentas" element={<TesoreriaPage />} />
            <Route path="perfil-publico" element={<ModuleRoute modulo="configuracion" accion="editar"><PerfilPublicoPage /></ModuleRoute>} />
            <Route path="mensajeria" element={<MensajeriaPage />} />
          </Route>

          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
    </Suspense>
  );
}

/**
 * Gate de permisos para rutas. La visibilidad la decide SIEMPRE el permiso
 * granular del módulo (`getPermiso`), nunca el rol. Si el usuario no lo
 * tiene, redirige a "/app". La seguridad real es server-side (RLS + RPC gates).
 */
function ModuleRoute({
  children,
  modulo,
  modulos,
  accion = 'ver',
}: {
  children: ReactNode;
  modulo?: string;
  /** Alternativa a `modulo`: acceso si tiene el permiso en alguno. */
  modulos?: string[];
  accion?: 'ver' | 'editar';
}) {
  const { user } = useSession();
  const permitido = modulos?.length
    ? modulos.some((m) => getPermiso(user, m, accion))
    : modulo
      ? getPermiso(user, modulo, accion)
      : true;
  if (!permitido) {
    return <Navigate to="/app" replace />;
  }
  return <>{children}</>;
}
