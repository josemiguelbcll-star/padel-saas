import {
  LayoutDashboard,
  CalendarDays,
  CalendarClock,
  Repeat,
  Trophy,
  Users,
  Wallet,
  ArrowLeftRight,
  ShoppingCart,
  Package,
  PieChart,
  LineChart,
  TrendingDown,
  TrendingUp,
  Receipt,
  FileText,
  Settings,
  Smartphone,
  type LucideIcon,
} from 'lucide-react';

export interface NavSubItem {
  label: string;
  /** Path + search opcional (ej. '/buffet?linea=buffet'). El highlight
   *  activo compara también el querystring. */
  to: string;
  icon?: LucideIcon;
  /**
   * Clave del módulo de permisos que controla este sub-item (ver
   * `lib/permisos.ts`). Si está presente, la visibilidad la decide
   * SIEMPRE `getPermiso(user, modulo, 'ver')`: lo que el admin concede
   * en "Permisos del vendedor" manda, nunca el rol.
   */
  modulo?: string;
  /**
   * Alternativa a `modulo`: el item se muestra si el usuario tiene `ver`
   * en AL MENOS uno de estos módulos (ej. Inventario es visible con
   * `inventario` o con `ordenes_compra`).
   */
  modulos?: string[];
  /** Restringe la navegación a usuarios con rol administrador. */
  soloAdmin?: boolean;
}

export interface NavItem {
  label: string;
  to: string;
  icon: LucideIcon;
  disabled?: boolean;
  /**
   * Clave del módulo de permisos que controla este item (ver `lib/permisos.ts`).
   * La visibilidad la decide SIEMPRE `getPermiso(user, modulo, 'ver')`:
   * lo que el admin concede en "Permisos del vendedor" se respeta y nunca
   * puede ser tapado por un gate de rol.
   */
  modulo?: string;
  /** Igual que en NavSubItem: visible si tiene `ver` en alguno. */
  modulos?: string[];
  /** Restringe la navegación a usuarios con rol administrador. */
  soloAdmin?: boolean;
  /** Sub-items en dropdown colapsable debajo del padre. */
  children?: NavSubItem[];
}

/**
 * Items del menú lateral.
 *
 * "Mostrador" y "Finanzas" son padres con sub-items expandidos
 * (acordeón visual). Cada uno descompone visualmente una zona del
 * SaaS:
 *   - Mostrador → Buffet / Shop (vistas filtradas del POS).
 *   - Finanzas → Gastos / Otros ingresos (pantallas separadas).
 *
 * Gastos y Otros ingresos son cargables por admin Y vendedor (la RLS
 * server-side aplica). No los gateamos en el sidebar.
 */
export const navItems: NavItem[] = [
  { label: 'Dashboard', to: '/app', icon: LayoutDashboard },
  {
    label: 'Reservas',
    to: '/app/reservas',
    icon: CalendarDays,
    modulo: 'reservas',
    children: [
      { label: 'Grilla del día', to: '/app/reservas', icon: CalendarClock },
      { label: 'Reservas MatchGo', to: '/app/reservas-matchgo', icon: Smartphone, modulo: 'reservas' },
      { label: 'Turnos fijos', to: '/app/turnos-fijos', icon: Repeat },
    ],
  },
  { label: 'Torneos', to: '/app/torneos', icon: Trophy, modulo: 'torneos' },
  { label: 'Jugadores', to: '/app/jugadores', icon: Users, modulo: 'reservas' },
  { label: 'Noticias', to: '/app/noticias', icon: Smartphone, modulo: 'noticias' },
  {
    label: 'Caja',
    to: '/app/caja',
    icon: Wallet,
    modulo: 'caja',
    children: [
      { label: 'Efectivo', to: '/app/caja/efectivo', icon: Wallet },
      { label: 'Transferencias', to: '/app/caja/transferencias', icon: ArrowLeftRight },
      { label: 'Arqueo de Caja', to: '/app/caja/arqueos', icon: Receipt, modulo: 'caja_arqueos' },
      { label: 'Informe de turno', to: '/app/caja/informe', icon: FileText, soloAdmin: true }
    ],
  },
  {
    label: 'Mostrador',
    to: '/app/buffet',
    icon: ShoppingCart,
    modulo: 'mostrador',
    children: [
      { label: 'Buffet', to: '/app/buffet?linea=buffet' },
      { label: 'Shop', to: '/app/buffet?linea=shop' },
    ],
  },
  {
    label: 'Finanzas',
    to: '/app/finanzas',
    icon: PieChart,
    modulo: 'finanzas',
    children: [
      { label: 'Flujo de caja', to: '/app/flujo-caja', icon: LineChart },
      { label: 'Gastos', to: '/app/gastos', icon: TrendingDown },
      { label: 'Ingresos', to: '/app/otros-ingresos', icon: TrendingUp },
      { label: 'Cuentas por pagar', to: '/app/cxp', icon: Receipt },
      { label: 'Anulaciones', to: '/app/anulaciones', icon: FileText, modulo: 'anulaciones' },
    ],
  },
  {
    label: 'Inventario',
    to: '/app/inventario',
    icon: Package,
    modulos: ['inventario', 'ordenes_compra'],
  },
  { label: 'Configuración', to: '/app/configuracion', icon: Settings, modulo: 'configuracion' },
];
