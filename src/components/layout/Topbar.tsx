import { useEffect, useState } from 'react';
import { Menu, RefreshCw } from 'lucide-react';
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
