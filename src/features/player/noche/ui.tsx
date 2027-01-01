import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { iniciales } from './utils';

// ── Íconos ──────────────────────────────────────────────────────────────────
const TRAZOS = {
  casa: <path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z" />,
  cancha: <><rect x="3" y="5" width="18" height="14" rx="1.5" /><path d="M12 3v18M7 5v14M17 5v14" /></>,
  mas: <path d="M12 5v14M5 12h14" />,
  campana: <path d="M6 17V11a6 6 0 0 1 12 0v6l1.5 2h-15zM10 21h4" />,
  persona: <><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4.5 3.5-7 8-7s8 2.5 8 7" /></>,
  volver: <path d="M15 5l-7 7 7 7" />,
  seguir: <path d="M9 5l7 7-7 7" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  reloj: <><circle cx="12" cy="12" r="8" /><path d="M12 8v4l3 2" /></>,
  subir: <path d="M12 16V4M7 9l5-5 5 5M4 16v4h16v-4" />,
  compartir: <path d="M12 15V4M8 8l4-4 4 4M5 13v7h14v-7" />,
  mensaje: <path d="M4 20l1.3-4A8 8 0 1 1 8.5 19z" />,
  equipo: <><circle cx="9" cy="8" r="3.5" /><path d="M3 20c0-3.5 2.5-5.5 6-5.5s6 2 6 5.5M18 8v6M15 11h6" /></>,
  lugar: <><path d="M12 21s7-6 7-11a7 7 0 0 0-14 0c0 5 7 11 7 11z" /><circle cx="12" cy="10" r="2.5" /></>,
  cruz: <path d="M6 6l12 12M18 6L6 18" />,
  buscar: <><circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4.3-4.3" /></>,
} as const;
export type NombreIcono = keyof typeof TRAZOS;

export function Icono({ n, size = 22, grosor = 2.2, className }: { n: NombreIcono; size?: number; grosor?: number; className?: string }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={grosor} strokeLinecap="round" strokeLinejoin="round" className={cn('shrink-0', className)}>
      {TRAZOS[n]}
    </svg>
  );
}

export function Logo() {
  return (
    <div className="flex items-center gap-2">
      <svg role="img" aria-label="MatchGo" width="38" height="34" viewBox="14 18 262 228" fill="none">
        <path d="M40 220L70 40L150 120L250 40" stroke="#fff" strokeWidth="34" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M170 170L240 100" stroke="var(--mgn-verde)" strokeWidth="28" strokeLinecap="round" />
        <circle cx="175" cy="205" r="28" fill="var(--mgn-lima)" />
        <path d="M122 192L140 205L122 218" stroke="var(--mgn-verde)" strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <span aria-hidden="true" className="text-[27px] font-bold leading-none" style={{ fontFamily: 'Arial, Helvetica, sans-serif' }}>
        Match<span style={{ color: '#5be06b' }}>Go</span>
      </span>
    </div>
  );
}

// ── Avatar ──────────────────────────────────────────────────────────────────
const COLORES = ['#d9f23b', '#8fd9ff', '#ffc65c', '#ffb3a1', '#c9b8ff', '#9be8b4'];
function colorDe(nombre: string): string {
  let h = 0;
  for (const c of nombre) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return COLORES[h % COLORES.length] ?? '#d9f23b';
}

/** `puesto`: en un equipo, un color distinto por lugar. Si no, sale del nombre. */
export function Avatar({ nombre, foto, size = 44, className, puesto }: { nombre: string; foto?: string | null; size?: number; className?: string; puesto?: number }) {
  if (foto) {
    return <img src={foto} alt="" width={size} height={size} className={cn('shrink-0 rounded-full object-cover', className)} style={{ width: size, height: size }} />;
  }
  return (
    <span aria-hidden="true" className={cn('flex shrink-0 items-center justify-center rounded-full font-bold text-noche-fondo', className)}
      style={{ width: size, height: size, background: puesto === undefined ? colorDe(nombre) : COLORES[puesto % COLORES.length], fontSize: Math.max(13, Math.round(size / 3)) }}>
      {iniciales(nombre)}
    </span>
  );
}

// ── Botones y estructura ────────────────────────────────────────────────────
type Tono = 'lima' | 'oscuro' | 'panel';
const TONOS: Record<Tono, string> = {
  lima: 'bg-noche-lima text-noche-fondo',
  oscuro: 'bg-noche-suave text-noche-texto',
  panel: 'bg-noche-panel text-noche-texto',
};

export function Boton({ tono = 'lima', chico, className, type = 'button', ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { tono?: Tono; chico?: boolean }) {
  return (
    <button type={type} {...p} className={cn(
      'flex items-center justify-center gap-2.5 rounded-full text-center font-bold transition active:scale-[0.98]',
      chico ? 'min-h-[46px] shrink-0 px-[18px] text-[15px]' : 'min-h-[56px] flex-1 px-5 text-[17px]',
      TONOS[tono], className)} />
  );
}

export function Volver({ a, sobreFoto }: { a?: string; sobreFoto?: boolean }) {
  const navigate = useNavigate();
  return (
    <button type="button" aria-label="Volver" onClick={() => (a ? navigate(a) : navigate(-1))}
      className={cn('flex h-11 w-11 shrink-0 items-center justify-center rounded-full', sobreFoto ? 'bg-noche-fondo/70' : 'bg-noche-panel')}
      style={sobreFoto ? { background: 'rgba(7,18,46,.7)' } : undefined}>
      <Icono n="volver" />
    </button>
  );
}

export function Titulo({ children, size = 30, className }: { children: ReactNode; size?: number; className?: string }) {
  return <h1 className={cn('mgn-titulo', className)} style={{ fontSize: size, lineHeight: 1.12 }}>{children}</h1>;
}
export function Subtitulo({ children }: { children: ReactNode }) {
  return <h2 className="mgn-titulo text-[18px]">{children}</h2>;
}

export function DosLineas({ a, b, className }: { a: ReactNode; b?: ReactNode; className?: string }) {
  return (
    <div className={cn('flex min-w-0 flex-1 flex-col gap-0.5', className)}>
      <span className="text-[16px] font-bold leading-snug">{a}</span>
      {b != null && <span className="text-[14px] leading-snug text-noche-tenue">{b}</span>}
    </div>
  );
}

/** Pie fijo con las acciones de la pantalla. */
export function Pie({ children }: { children: ReactNode }) {
  return (
    <div className="mgn-pie flex shrink-0 flex-col gap-2.5 bg-noche-barra px-5 pt-3.5" style={{ paddingBottom: 'max(26px, env(safe-area-inset-bottom))' }}>
      {children}
    </div>
  );
}

/** Control de dos o tres opciones. */
export function Segmentos<T extends string>({ opciones, valor, onCambio, etiqueta }: {
  opciones: readonly T[]; valor: T; onCambio: (v: T) => void; etiqueta: string;
}) {
  return (
    <div role="group" aria-label={etiqueta} className="grid gap-1 rounded-[26px] bg-noche-panel p-1"
      style={{ gridTemplateColumns: `repeat(${opciones.length}, minmax(0, 1fr))` }}>
      {opciones.map((o) => (
        <button key={o} type="button" aria-pressed={o === valor} onClick={() => onCambio(o)}
          className={cn('min-h-[44px] rounded-full text-[15px] font-semibold transition', o === valor ? 'bg-noche-lima text-noche-fondo' : 'text-noche-texto')}>
          {o}
        </button>
      ))}
    </div>
  );
}

export function TextoError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return <p role="alert" className="rounded-2xl bg-noche-panel px-4 py-3 text-[15px] font-semibold text-noche-alerta">{children}</p>;
}

export function Vacio({ titulo, texto, children }: { titulo: string; texto: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 rounded-[20px] bg-noche-panel p-5">
      <span className="mgn-titulo text-[19px]">{titulo}</span>
      <span className="text-[15px] leading-relaxed text-noche-tenue">{texto}</span>
      {children && <div className="mt-1 flex">{children}</div>}
    </div>
  );
}

export function Hoja({ titulo, onCerrar, children }: { titulo: string; onCerrar: () => void; children: ReactNode }) {
  return (
    <div className="absolute inset-0 z-40 flex flex-col justify-end md:items-center md:justify-center md:p-8" role="dialog" aria-modal="true" aria-label={titulo}>
      <button type="button" aria-label="Cerrar" onClick={onCerrar} className="flex-1 md:absolute md:inset-0" style={{ background: 'rgba(3,8,22,.7)' }} />
      <div className="mgn-desliza flex max-h-[85%] flex-col gap-4 rounded-t-[28px] bg-noche-barra px-5 pt-5 md:relative md:w-full md:max-w-[540px] md:rounded-[28px] md:px-7 md:pt-7" style={{ paddingBottom: 'max(26px, env(safe-area-inset-bottom))' }}>
        <div className="flex items-center justify-between gap-3">
          <Subtitulo>{titulo}</Subtitulo>
          <button type="button" aria-label="Cerrar" onClick={onCerrar} className="flex h-11 w-11 items-center justify-center rounded-full bg-noche-panel"><Icono n="cruz" /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ── Cancha ──────────────────────────────────────────────────────────────────
/** Cancha en perspectiva, 350 x 300. Los jugadores van posicionados encima. */
export function CanchaPerspectiva() {
  return (
    <svg aria-hidden="true" width="350" height="300" viewBox="0 0 350 300" fill="none" className="absolute inset-0">
      <path d="M80 60L80 14L270 14L270 60z" fill="#8fd9ff" fillOpacity="0.13" stroke="#8fd9ff" strokeOpacity="0.55" strokeWidth="1.5" />
      <path d="M80 14L10 196L10 290L80 60zM270 14L340 196L340 290L270 60z" fill="#8fd9ff" fillOpacity="0.07" stroke="#8fd9ff" strokeOpacity="0.35" strokeWidth="1.5" />
      <path d="M143 14v46M207 14v46" stroke="#8fd9ff" strokeOpacity="0.4" strokeWidth="1.5" />
      <path d="M10 290L340 290L270 60L80 60z" fill="var(--mgn-azul)" />
      <path d="M10 290L340 290L270 60L80 60zM26.4 236H323.6M73.6 81.2H276.4M175 236V81.2" stroke="#fff" strokeWidth="2.5" strokeLinejoin="round" />
      <path d="M54.4 144.1H295.6V122H54.4z" fill="var(--mgn-fondo)" fillOpacity="0.55" />
      <path d="M54.4 122H295.6" stroke="#fff" strokeWidth="4" />
      <path d="M54.4 146V118M295.6 146V118" stroke="var(--mgn-lima)" strokeWidth="4" strokeLinecap="round" />
    </svg>
  );
}

/** Cancha chica: cuántos lugares están ocupados. */
export function MiniCancha({ ocupados }: { ocupados: number }) {
  const puntos = [[18, 13], [18, 33], [42, 13], [42, 33]] as const;
  return (
    <svg role="img" aria-label={`${ocupados} de 4 jugadores`} width="84" height="66" viewBox="0 0 60 48" fill="none" className="shrink-0">
      <rect x="1" y="1" width="58" height="46" rx="2" fill="var(--mgn-azul)" stroke="#fff" strokeWidth="1.5" />
      <path d="M30 1v46" stroke="#fff" strokeWidth="2" />
      <path d="M9 1v46M51 1v46M9 24h42" stroke="#fff" strokeOpacity="0.6" />
      {puntos.map(([x, y], i) => i < ocupados
        ? <circle key={i} cx={x} cy={y} r="5.5" fill="var(--mgn-texto)" />
        : <circle key={i} cx={x} cy={y} r="5.5" fill="var(--mgn-fondo)" stroke="var(--mgn-lima)" strokeWidth="1.8" strokeDasharray="2.5 2" />)}
    </svg>
  );
}

// ── Navegación ──────────────────────────────────────────────────────────────
export type Seccion = 'inicio' | 'partidos' | 'avisos' | 'perfil';
export function BarraInferior({ activa, avisos }: { activa: Seccion; avisos: number }) {
  const navigate = useNavigate();
  const item = (id: Seccion, icono: NombreIcono, texto: string, ruta: string) => (
    <button type="button" onClick={() => navigate(ruta)} aria-current={activa === id ? 'page' : undefined}
      aria-label={id === 'avisos' && avisos > 0 ? `Avisos, ${avisos} sin leer` : undefined}
      className={cn('relative flex min-h-[48px] flex-col items-center justify-center gap-1 text-[12px]', activa === id ? 'font-bold text-noche-lima' : 'font-semibold text-noche-tenue')}>
      <span className="relative">
        <Icono n={icono} size={23} grosor={2} />
        {id === 'avisos' && avisos > 0 && <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full" style={{ background: '#ff7a59' }} />}
      </span>
      {texto}
    </button>
  );
  return (
    <nav aria-label="Principal" className="grid md:hidden shrink-0 grid-cols-5 items-center bg-noche-barra px-3 pt-2" style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}>
      {item('inicio', 'casa', 'Inicio', '/player')}
      {item('partidos', 'cancha', 'Partidos', '/player/partidos')}
      <button type="button" aria-label="Reservar cancha" onClick={() => navigate('/player/reservar')}
        className="flex h-[60px] w-[60px] items-center justify-center justify-self-center rounded-full bg-noche-lima text-noche-fondo transition active:scale-95">
        <Icono n="mas" size={28} grosor={2.6} />
      </button>
      {item('avisos', 'campana', 'Avisos', '/player/avisos')}
      {item('perfil', 'persona', 'Perfil', '/player/perfil')}
    </nav>
  );
}

/** Navegación de computadora y tablet: va arriba, en todas las pantallas. */
export function BarraSuperior({ activa, avisos, nombre, foto }: { activa: Seccion | null; avisos: number; nombre: string; foto?: string | null }) {
  const navigate = useNavigate();
  const item = (id: Seccion, texto: string, ruta: string) => (
    <button type="button" onClick={() => navigate(ruta)} aria-current={activa === id ? 'page' : undefined}
      aria-label={id === 'avisos' && avisos > 0 ? `Avisos, ${avisos} sin leer` : undefined}
      className={cn('flex min-h-[44px] items-center gap-2 rounded-full px-4 text-[16px] font-semibold', activa === id ? 'bg-noche-panel text-noche-texto' : 'text-noche-tenue')}>
      {texto}
      {id === 'avisos' && avisos > 0 && <span className="flex h-[22px] min-w-[22px] items-center justify-center rounded-full bg-noche-alerta px-1.5 text-[13px] font-bold text-noche-fondo">{avisos}</span>}
    </button>
  );
  return (
    <header className="mgn-lados hidden h-[76px] shrink-0 items-center gap-8 bg-noche-barra md:flex">
      <button type="button" aria-label="MatchGo, ir al inicio" onClick={() => navigate('/player')} className="min-h-[44px]"><Logo /></button>
      <nav aria-label="Principal" className="flex flex-1 items-center gap-1">
        {item('inicio', 'Inicio', '/player')}
        {item('partidos', 'Partidos', '/player/partidos')}
        {item('avisos', 'Avisos', '/player/avisos')}
      </nav>
      <Boton chico onClick={() => navigate('/player/reservar')}>Reservar<span className="-ml-1.5 hidden lg:inline">cancha</span></Boton>
      <button type="button" aria-label="Mi perfil" aria-current={activa === 'perfil' ? 'page' : undefined} onClick={() => navigate('/player/perfil')}
        className={cn('-ml-4 rounded-full border-2 p-0.5', activa === 'perfil' ? 'border-noche-lima' : 'border-transparent')}>
        <Avatar nombre={nombre || 'Yo'} foto={foto} size={42} />
      </button>
    </header>
  );
}
