import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Menu, Bell, RefreshCw } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useSession } from '@/features/auth';
import { CajaEstadoBadge } from '@/features/caja';
import { getLogoClubUrl } from '@/lib/clubBrand';
import { useLiveNotifications } from '@/hooks/useLiveNotifications';
import { Switch } from '@/components/ui/switch';
import { usePushNotifications } from '@/hooks/usePushNotifications';
import { ThemeToggle } from './ThemeToggle';

interface TopbarProps {
  onMenuClick: () => void;
}

function initials(nombre: string): string {
  const parts = nombre.trim().split(/\s+/).filter(Boolean);
  const first = parts[0]?.charAt(0) ?? '';
  const last = parts.length > 1 ? (parts[parts.length - 1]?.charAt(0) ?? '') : '';
  const result = (first + last).toUpperCase();
  return result || '?';
}

function rolLabel(rol: 'admin' | 'vendedor' | undefined): string {
  if (rol === 'admin') return 'Administrador';
  if (rol === 'vendedor') return 'Vendedor';
  return '—';
}

export function Topbar({ onMenuClick }: TopbarProps) {
  const queryClient = useQueryClient();
  const { user, club, signOut, isImpersonating, stopImpersonating } = useSession();
  const { notifications, unreadCount, markAllAsRead } = useLiveNotifications();
  const { webPushActivo, solicitarPermisoWebPush, desactivarWebPush } = usePushNotifications();
  const [toggling, setToggling] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const handleRefresh = async () => {
    setIsRefreshing(true);
    try {
      await queryClient.invalidateQueries();
    } finally {
      setTimeout(() => setIsRefreshing(false), 500);
    }
  };

  const handleTogglePush = async (checked: boolean) => {
    if (!user?.id) return;
    setToggling(true);
    try {
      if (checked) {
        const success = await solicitarPermisoWebPush(user.id);
        if (!success) {
          alert('No se pudieron activar las notificaciones. Asegurate de dar permisos en tu navegador.');
        }
      } else {
        await desactivarWebPush(user.id);
      }
    } catch (err) {
      console.error('[WebPush] Error al alternar notificaciones:', err);
    } finally {
      setToggling(false);
    }
  };

  // Logo: si el path falla cargar (archivo borrado, network, path
  // stale tras un cleanup parcial), caemos elegante a "solo nombre"
  // vía el onError del <img>. Cuando el path cambia (admin subió uno
  // nuevo), reseteamos el flag para que la imagen nueva tenga su
  // chance — un fallo anterior no debe bloquear un logo nuevo.
  const logoUrl = getLogoClubUrl(club?.logo_path ?? null);
  const [logoError, setLogoError] = useState(false);
  useEffect(() => {
    setLogoError(false);
  }, [club?.logo_path]);
  const muestraLogo = !!logoUrl && !logoError;

  return (
    <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b border-border bg-background/95 px-3 backdrop-blur supports-[backdrop-filter]:bg-background/80 print:hidden md:px-6">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="md:hidden"
        onClick={onMenuClick}
        aria-label="Abrir menú"
      >
        <Menu className="h-5 w-5" />
      </Button>

      {/* Identidad del club: logo (si existe) + nombre.
          El logo cae al fallback "solo nombre" si la imagen falla
          cargar (archivo borrado, path stale, network). El `key` sobre
          el <img> resetea el state de error cuando el path cambia —
          un logo nuevo siempre tiene una nueva chance. */}
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {muestraLogo && (
          <img
            key={club?.logo_path ?? ''}
            src={logoUrl ?? ''}
            alt={`Logo de ${club?.nombre ?? 'el club'}`}
            onError={() => setLogoError(true)}
            className="h-7 max-w-[5rem] shrink-0 rounded object-contain"
          />
        )}
        <span className="truncate text-base font-semibold text-foreground">
          {club?.nombre ?? '—'}
        </span>
      </div>

      {/* Estado de caja — lee el estado real (useCajaAbierta) y linkea a /caja. */}
      <CajaEstadoBadge />

      {/* Tema claro/oscuro */}
      <ThemeToggle />

      {/* Botón de recarga general de datos */}
      <button
        type="button"
        onClick={handleRefresh}
        disabled={isRefreshing}
        className="rounded-full p-2 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 transition-transform"
        aria-label="Recargar datos del módulo"
        title="Recargar datos actualizados"
      >
        <RefreshCw className={cn("h-4 w-4", isRefreshing && "animate-spin text-primary")} />
      </button>

      {/* Campanita de Alarmas / Notificaciones */}
      <DropdownMenu onOpenChange={(open) => { if (open) markAllAsRead(); }}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="relative rounded-full p-2 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            aria-label="Notificaciones"
          >
            <Bell className="h-5 w-5" />
            {unreadCount > 0 && (
              <span className="absolute right-1.5 top-1.5 flex h-2.5 w-2.5">
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-red-400 opacity-75"></span>
                <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-red-500"></span>
              </span>
            )}
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-80 p-2">
          <DropdownMenuLabel className="flex items-center justify-between px-2 py-1.5 text-xs font-semibold">
            <span>Notificaciones de reservas</span>
            {unreadCount > 0 && (
              <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-bold text-red-600">
                {unreadCount} nuevas
              </span>
            )}
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          
          <div className="max-h-64 overflow-y-auto py-1">
            {notifications.length === 0 ? (
              <div className="py-6 text-center text-xs text-muted-foreground">
                No hay notificaciones recientes
              </div>
            ) : (
              notifications.map((n) => (
                <div
                  key={n.id}
                  className={cn(
                    "flex flex-col gap-0.5 rounded-md px-2 py-2 text-xs transition-colors hover:bg-muted/50",
                    !n.read && "bg-primary/5 font-medium"
                  )}
                >
                  <div className="flex items-center justify-between gap-2 text-foreground">
                    <span className="truncate font-semibold">{n.titulo}</span>
                    <span className="shrink-0 text-[10px] text-muted-foreground">
                      {new Date(n.creada_en).toLocaleString('es-AR', {
                        day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit',
                      })}
                    </span>
                  </div>
                  <div className="text-[11px] text-muted-foreground">
                    {n.mensaje}
                  </div>
                </div>
              ))
            )}
          </div>
          
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild className="cursor-pointer justify-center text-center text-xs text-primary font-medium hover:bg-primary/5 focus:bg-primary/5">
            <Link to="/app/reservas">Ver todas las reservas</Link>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            aria-label="Menú de usuario"
          >
            <Avatar className="h-9 w-9">
              <AvatarFallback className="bg-primary/10 text-xs font-medium text-primary">
                {user ? initials(user.nombre) : '?'}
              </AvatarFallback>
            </Avatar>
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuLabel className="font-normal">
            <div className="flex flex-col">
              <span className="text-sm font-medium text-foreground">
                {user?.nombre ?? '—'}
              </span>
              <span className="text-xs text-muted-foreground">
                {rolLabel(user?.rol)}
              </span>
            </div>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <div 
            className="flex items-center justify-between px-3 py-2 text-sm"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            <span className="text-xs text-muted-foreground font-medium">Notificaciones Push</span>
            <Switch
              checked={webPushActivo}
              disabled={toggling}
              onCheckedChange={handleTogglePush}
            />
          </div>
          <DropdownMenuSeparator />
          {isImpersonating && (
            <>
              <DropdownMenuItem
                className="cursor-pointer text-amber-600 dark:text-amber-400 font-medium"
                onClick={async () => {
                  await stopImpersonating();
                  window.location.href = '/plataforma';
                }}
              >
                Volver a Plataforma
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <DropdownMenuItem
            onClick={() => {
              void signOut();
            }}
          >
            Cerrar sesión
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
  );
}
