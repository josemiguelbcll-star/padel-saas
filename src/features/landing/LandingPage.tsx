import './landing.css';
import { useState, useEffect, useMemo, useRef } from 'react';
import gsap from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';

gsap.registerPlugin(ScrollTrigger);
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  BarChart3,
  Building2,
  Calendar,
  CheckCircle2,
  ChevronDown,
  Clock,
  Layers,
  MapPin,
  Package,
  Receipt,
  Search,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Trophy,
  Users,
  UtensilsCrossed,
  Wallet,
} from 'lucide-react';

import { PadelScrollReveal } from './PadelScrollReveal';
import { PlayerNavDropdown } from './components/PlayerNavDropdown';
import { WhatsAppFloatingButton } from './components/WhatsAppFloatingButton';
import { DEPORTES_CATALOGO } from '@/lib/deportes';
import { useClubsPublicos } from './hooks/useClubsPublicos';
import { useSession } from '@/features/auth';
import { getLogoClubUrl } from '@/lib/clubBrand';

/**
 * Clubes destacados en la sección "Confían en nosotros" de la landing.
 * Se resuelven contra `v_clubes_publicos` por nombre (sin tildes);
 * si el club no existe o no tiene logo subido, se muestra el nombre
 * como wordmark tipográfico.
 */
const CLUBES_FIDELIDAD = [
  { match: ['signo'], nombre: 'Signo', claseTexto: 'text-slate-800 italic' },
  { match: ['domo'], nombre: 'Domo', claseTexto: 'text-emerald-700 uppercase tracking-[0.2em]' },
  { match: ['tucan'], nombre: 'Tucán', claseTexto: 'text-sky-700' },
  { match: ['black', 'rose'], nombre: 'Black Rose', claseTexto: 'text-rose-700 uppercase tracking-widest' },
  { match: ['verbum'], nombre: 'Verbum', claseTexto: 'text-violet-700 font-serif' },
] as const;

function normalizarNombreClub(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

}

export function LandingPage() {
  const navigate = useNavigate();
  const { user } = useSession();
  
  // Refs para animaciones fluidas con GSAP
  const landingContainerRef = useRef<HTMLDivElement>(null);
  const heroBadgeRef = useRef<HTMLAnchorElement>(null);
  const heroTitleRef = useRef<HTMLHeadingElement>(null);
  const heroSubtitleRef = useRef<HTMLParagraphElement>(null);
  const heroSearchBarRef = useRef<HTMLDivElement>(null);
  const heroTagsRef = useRef<HTMLDivElement>(null);
  const liveSectionRef = useRef<HTMLElement>(null);
  const splitSectionRef = useRef<HTMLElement>(null);
  const featuresSectionRef = useRef<HTMLElement>(null);
  const previewCardRef = useRef<HTMLDivElement>(null);
  const faqSectionRef = useRef<HTMLElement>(null);
  
  // Real dynamic dates (Próximos 7 días)
  const dateOptions = useMemo(() => {
    const DIAS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    const now = new Date();
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(now.getTime() + i * 86400000);
      const iso = d.toISOString().slice(0, 10);
      const dayMonth = d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit' });
      let label = `${DIAS[d.getDay()]} ${dayMonth}`;
      if (i === 0) label = `Hoy ${dayMonth}`;
      if (i === 1) label = `Mañana ${dayMonth}`;
      return { iso, label };
    });
  }, []);

  // Clubes y deportes reales desde la base de datos
  const { ciudades, getDeportesPorCiudad, clubs: clubesPublicos } = useClubsPublicos();

  // Logos reales de los clubes destacados (logo_path → URL pública del
  // bucket logos-clubes). Fallback: wordmark con el nombre.
  const clubesFidelidad = useMemo(() => {
    return CLUBES_FIDELIDAD.map((def) => {
      const club = clubesPublicos.find((c) => {
        const nombreNorm = normalizarNombreClub(c.nombre);
        // TODAS las keywords deben estar en el nombre (evita que
        // "black" solo matchee otro club que no sea Black Rose).
        return def.match.every((k) => nombreNorm.includes(k));
      });
      return {
        nombre: club?.nombre ?? def.nombre,
        logo: club?.logo_path ? getLogoClubUrl(club.logo_path) : null,
        claseTexto: def.claseTexto,
      };
    });
  }, [clubesPublicos]);

  // Hero Floating Search Bar state
  const [selectedCity, setSelectedCity] = useState('Salta');
  const [selectedSport, setSelectedSport] = useState<string>('padel');
  const [selectedDateISO, setSelectedDateISO] = useState<string>(() => dateOptions[1]?.iso || dateOptions[0]?.iso || '');
  const [selectedTime, setSelectedTime] = useState('14:30hs');
  const [activeSlot, setActiveSlot] = useState<string>('14:30');

  const selectedDateLabel = useMemo(() => {
    return dateOptions.find((d) => d.iso === selectedDateISO)?.label || 'Hoy';
  }, [dateOptions, selectedDateISO]);

  // Mantener sincronizado si la ciudad o deportes disponibles cambian
  useEffect(() => {
    if (ciudades.length > 0 && !ciudades.includes(selectedCity) && ciudades[0]) {
      setSelectedCity(ciudades[0]);
    }
  }, [ciudades, selectedCity]);

  const sportsForCity = useMemo(() => {
    const list = getDeportesPorCiudad(selectedCity);
    return list.length > 0 ? list : [DEPORTES_CATALOGO[0]!];
  }, [getDeportesPorCiudad, selectedCity]);

  useEffect(() => {
    if (sportsForCity.length > 0 && !sportsForCity.some((s) => s.id === selectedSport) && sportsForCity[0]) {
      setSelectedSport(sportsForCity[0].id);
    }
  }, [sportsForCity, selectedSport]);
  
  const [activeFeatureTab, setActiveFeatureTab] = useState<number>(0);
  const [openFaq, setOpenFaq] = useState<number | null>(null);

  // Active showcase photo index in hero
  const [activePhotoIdx, setActivePhotoIdx] = useState<number>(0);

  const courtShowcasePhotos = [
    {
      url: '/assets/padel-1.jpg',
      title: 'Cancha 1 · Cristal Panorámico Pro',
      tag: 'Pádel Indoor · Salta',
      price: '$36.000 / 90 min',
      desc: 'Cristal templado 12mm e iluminación LED profesional sin reflejo.',
    },
    {
      url: '/assets/act-padel-a.jpg',
      title: 'Cancha 2 · Partidos y Torneos',
      tag: 'Comunidad Activa',
      price: '$36.000 / 90 min',
      desc: 'Ambiente climatizado, gradas y transmisión en vivo de partidos.',
    },
    {
      url: '/assets/padel-2.jpg',
      title: 'Cancha 3 · Pista Techada Climatizada',
      tag: 'Césped Texturado',
      price: '$34.000 / 90 min',
      desc: 'Superficie de máxima tracción ideal para juego rápido y seguro.',
    },
    {
      url: '/assets/tennis-1.jpg',
      title: 'Cancha 4 · Tenis Polvo de Ladrillo',
      tag: 'Tenis Single & Dobles',
      price: '$28.000 / 60 min',
      desc: 'Mantenimiento diario de polvo con riego automático y flejes profesionales.',
    },
  ];

  // Auto rotate showcase photo every 5 seconds
  useEffect(() => {
    const timer = setInterval(() => {
      setActivePhotoIdx((prev) => (prev + 1) % courtShowcasePhotos.length);
    }, 5000);
    return () => clearInterval(timer);
  }, []);

  // Split demo state
  // Animaciones globales GSAP con ScrollTrigger
  useEffect(() => {
    const ctx = gsap.context(() => {
      // 1. Hero Entrance timeline
      const heroTl = gsap.timeline({ defaults: { ease: 'power3.out' } });

      if (heroBadgeRef.current) {
        heroTl.fromTo(
          heroBadgeRef.current,
          { opacity: 0, y: -18, scale: 0.95 },
          { opacity: 1, y: 0, scale: 1, duration: 0.6 }
        );
      }
      if (heroTitleRef.current) {
        heroTl.fromTo(
          heroTitleRef.current,
          { opacity: 0, y: 35 },
          { opacity: 1, y: 0, duration: 0.8 },
          '-=0.4'
        );
      }
      if (heroSubtitleRef.current) {
        heroTl.fromTo(
          heroSubtitleRef.current,
          { opacity: 0, y: 25 },
          { opacity: 1, y: 0, duration: 0.6 },
          '-=0.5'
        );
      }
      if (heroSearchBarRef.current) {
        heroTl.fromTo(
          heroSearchBarRef.current,
          { opacity: 0, y: 35, scale: 0.96 },
          { opacity: 1, y: 0, scale: 1, duration: 0.7, ease: 'back.out(1.3)' },
          '-=0.4'
        );
      }
      if (heroTagsRef.current) {
        heroTl.fromTo(
          heroTagsRef.current,
          { opacity: 0, y: 15 },
          { opacity: 1, y: 0, duration: 0.5 },
          '-=0.3'
        );
      }

      // 2. Disponibilidad en vivo section reveal
      if (liveSectionRef.current) {
        const headerEl = liveSectionRef.current.querySelector('.gsap-reveal-header');
        if (headerEl) {
          gsap.fromTo(
            headerEl,
            { opacity: 0, y: 30 },
            {
              opacity: 1,
              y: 0,
              duration: 0.7,
              ease: 'power2.out',
              scrollTrigger: {
                trigger: liveSectionRef.current,
                start: 'top 80%',
              },
            }
          );
        }

        const grillaEl = liveSectionRef.current.querySelector('.grilla-simulator');
        if (grillaEl) {
          gsap.fromTo(
            grillaEl,
            { opacity: 0, x: -35 },
            {
              opacity: 1,
              x: 0,
              duration: 0.8,
              ease: 'power2.out',
              scrollTrigger: {
                trigger: liveSectionRef.current,
                start: 'top 75%',
              },
            }
          );
        }

        const quickCards = liveSectionRef.current.querySelectorAll('.athletic-card');
        if (quickCards.length > 0) {
          gsap.fromTo(
            quickCards,
            { opacity: 0, x: 35 },
            {
              opacity: 1,
              x: 0,
              duration: 0.7,
              stagger: 0.14,
              ease: 'power2.out',
              scrollTrigger: {
                trigger: liveSectionRef.current,
                start: 'top 75%',
              },
            }
          );
        }
      }

      // 3. Match Bill Split section reveal
      if (splitSectionRef.current) {
        const textCol = splitSectionRef.current.querySelector('.split-text-col');
        if (textCol) {
          gsap.fromTo(
            textCol,
            { opacity: 0, y: 30 },
            {
              opacity: 1,
              y: 0,
              duration: 0.8,
              ease: 'power2.out',
              scrollTrigger: {
                trigger: splitSectionRef.current,
                start: 'top 75%',
              },
            }
          );
        }

        const cardCol = splitSectionRef.current.querySelector('.split-card-col');
        if (cardCol) {
          gsap.fromTo(
            cardCol,
            { opacity: 0, y: 40, scale: 0.96 },
            {
              opacity: 1,
              y: 0,
              scale: 1,
              duration: 0.8,
              ease: 'power2.out',
              scrollTrigger: {
                trigger: splitSectionRef.current,
                start: 'top 75%',
              },
            }
          );
        }
      }

      // 4. Features tabs section reveal
      if (featuresSectionRef.current) {
        const featHeader = featuresSectionRef.current.querySelector('.features-header');
        if (featHeader) {
          gsap.fromTo(
            featHeader,
            { opacity: 0, y: 30 },
            {
              opacity: 1,
              y: 0,
              duration: 0.7,
              ease: 'power2.out',
              scrollTrigger: {
                trigger: featuresSectionRef.current,
                start: 'top 80%',
              },
            }
          );
        }

        const featPills = featuresSectionRef.current.querySelectorAll('.feature-tab-pill');
        if (featPills.length > 0) {
          gsap.fromTo(
            featPills,
            { opacity: 0, y: 15, scale: 0.95 },
            {
              opacity: 1,
              y: 0,
              scale: 1,
              duration: 0.5,
              stagger: 0.08,
              ease: 'power2.out',
              scrollTrigger: {
                trigger: featuresSectionRef.current,
                start: 'top 75%',
              },
            }
          );
        }
      }

      // 5. FAQ items reveal
      if (faqSectionRef.current) {
        const faqCards = faqSectionRef.current.querySelectorAll('.faq-item-card');
        if (faqCards.length > 0) {
          gsap.fromTo(
            faqCards,
            { opacity: 0, y: 25 },
            {
              opacity: 1,
              y: 0,
              duration: 0.5,
              stagger: 0.1,
              ease: 'power2.out',
              scrollTrigger: {
                trigger: faqSectionRef.current,
                start: 'top 80%',
              },
            }
          );
        }
      }
    }, landingContainerRef);

    return () => ctx.revert();
  }, []);

  // Transición suave con GSAP al cambiar de pestaña en funcionalidades
  useEffect(() => {
    if (previewCardRef.current) {
      gsap.fromTo(
        previewCardRef.current,
        { opacity: 0, y: 14, scale: 0.98 },
        { opacity: 1, y: 0, scale: 1, duration: 0.35, ease: 'power2.out' }
      );
    }
  }, [activeFeatureTab]);

  const [beverageCount, setBeverageCount] = useState(4);
  const [ballCount, setBallCount] = useState(2);

  const courtPrice = 36000;
  const beveragePrice = 2500;
  const ballPrice = 4500;

  const totalMatchBill = courtPrice + beverageCount * beveragePrice + ballCount * ballPrice;
  const perPlayerBill = Math.round(totalMatchBill / 4);

  const featureTabs = [
    {
      id: 0,
      badge: 'GRILLA EN VIVO',
      title: 'Agenda inteligente y disponibilidad en tiempo real',
      desc: 'Visualizá tus canchas de un vistazo. Reservas automáticas, turnos fijos programados y tarifas dinámicas por horario sin solapamientos.',
      bullets: [
        {
          title: 'Cero doble reserva',
          desc: 'Bloqueo instantáneo de franjas tanto en el portal público como en recepción.',
        },
        {
          title: 'Tarifas y duraciones flexibles',
          desc: 'Franjas de 60, 90 o 120 min con aumentos programados a futuro.',
        },
        {
          title: 'Turnos fijos automatizados',
          desc: 'Asigná abonados semanales y cobrá sus cuotas mensuales con un click.',
        },
      ],
      previewType: 'grilla' as const,
    },
    {
      id: 1,
      badge: 'DIVISIÓN DE PAGOS',
      title: 'Cuenta del turno con consumos y división por jugador',
      desc: 'Tratá cada turno como una mesa de restaurante. Cargá bebidas o pelotas y dividí la cuenta entre los 4 jugadores al instante.',
      bullets: [
        {
          title: 'Consumos acumulados al turno',
          desc: 'Sumá alquiler, bebidas y pelotas en una sola cuenta clara.',
        },
        {
          title: 'Reparto automático e informativo',
          desc: 'Calcula al instante cuánto le corresponde a cada integrante del partido.',
        },
        {
          title: 'Pagos mixtos por persona',
          desc: 'Uno paga en efectivo, otro con Mercado Pago o transferencia.',
        },
      ],
      previewType: 'cuenta' as const,
    },
    {
      id: 2,
      badge: 'FINANZAS AUTOMÁTICAS',
      title: 'Estado de Resultados y rentabilidad por unidad',
      desc: 'Lo que cobrás arriba se contabiliza abajo. Separá los números de Canchas, Buffet, Clases y Torneos sin Excel paralelo.',
      bullets: [
        {
          title: 'Margen real devengado',
          desc: 'Diferencia real entre cuándo se genera el ingreso y cuándo entra el dinero.',
        },
        {
          title: 'Flujo de caja proyectado',
          desc: 'Proyección a 30, 60 y 90 días encadenada al saldo bancario real.',
        },
        {
          title: 'Cierre de caja en 1 click',
          desc: 'Control estricto de arqueo diario por turno con trazabilidad de anulaciones.',
        },
      ],
      previewType: 'finanzas' as const,
    },
    {
      id: 3,
      badge: 'BUFFET & SHOP POS',
      title: 'Punto de venta integrado con control de stock',
      desc: 'Ventas directas en mostrador con descuento de inventario en vivo y alertas automáticas de reposición de mercadería.',
      bullets: [
        {
          title: 'Cobro exprés en mostrador',
          desc: 'Buscador veloz de productos con códigos de barra o categorías táctiles.',
        },
        {
          title: 'Alertas de stock bajo',
          desc: 'Te avisa antes de que te quedes sin pelotas, grips o bebidas frías.',
        },
        {
          title: 'Cálculo de CMV real',
          desc: 'El costo de mercadería entra al venderse, no al comprarse.',
        },
      ],
      previewType: 'buffet' as const,
    },
    {
      id: 4,
      badge: 'CLASES & ALUMNOS',
      title: 'Escuela de pádel con clases, profesores y cobros',
      desc: 'Manejá la oferta académica del club: clases regulares por nivel, profesores propios o externos y cobro de cuotas por alumno sin planillas paralelas.',
      bullets: [
        {
          title: 'Alumnos y niveles organizados',
          desc: 'Ficha de cada alumno con su nivel, clase asignada y estado de cuenta.',
        },
        {
          title: 'Cobros por clase con historial',
          desc: 'Registrá el pago de cada cuota con medio de pago y cuenta, y consultá quién debe.',
        },
        {
          title: 'Ocupación automática de canchas',
          desc: 'Las clases activas bloquean el horario en la grilla para que no se pisen con reservas.',
        },
      ],
      previewType: 'clases' as const,
    },
    {
      id: 5,
      badge: 'TORNEOS & DESAFÍOS',
      title: 'Competencia interna sin salir del sistema',
      desc: 'Armá torneos con llaves, categorías y fixture en la grilla, o habilitá desafíos 1v1 entre jugadores para mover la cancha toda la semana.',
      bullets: [
        {
          title: 'Torneos con fixture automático',
          desc: 'Generá las llaves por categoría y publicá los cruces en la agenda del club.',
        },
        {
          title: 'Desafíos entre jugadores',
          desc: 'Reto directo 1v1 con fecha, cancha y resultado cargado por el club.',
        },
        {
          title: 'Premios y puntos opcionales',
          desc: 'Sumá premios en efectivo o productos del shop a los ganadores.',
        },
      ],
      previewType: 'torneos' as const,
    },
    {
      id: 6,
      badge: 'TESORERÍA & CUENTAS',
      title: 'Multi-cuenta, transferencias y arqueo diario',
      desc: 'Cada peso entra a la cuenta que corresponde: efectivo del cajón, billetera virtual o banco. Transferí entre cuentas y arqueá el día en un click.',
      bullets: [
        {
          title: 'Cuentas físicas y bancarias',
          desc: 'Caja del club, Mercado Pago, banco y billeteras, cada una con su saldo real.',
        },
        {
          title: 'Transferencias auditadas',
          desc: 'Mové plata entre cuentas con registro de quién lo hizo y cuándo.',
        },
        {
          title: 'Arqueo con ajustes controlados',
          desc: 'Apertura, cobros del día, retiros y diferencia — todo trazable por usuario.',
        },
      ],
      previewType: 'tesoreria' as const,
    },
    {
      id: 7,
      badge: 'PROVEEDORES & COMPRAS',
      title: 'Abastecimiento con órdenes de compra y cuentas por pagar',
      desc: 'Del pedido al proveedor al ingreso a stock: órdenes de compra, recepción parcial y deuda registrada con vencimientos para no pagar de más ni de menos.',
      bullets: [
        {
          title: 'Órdenes de compra a proveedores',
          desc: 'Armá el pedido por proveedor, con precios de referencia y estado de cada orden.',
        },
        {
          title: 'Recepción que ingresa a stock',
          desc: 'Al recibir mercadería, el inventario se actualiza solo — parcial o total.',
        },
        {
          title: 'Cuentas por pagar con vencimientos',
          desc: 'Cada compra genera la deuda con fecha de vencimiento y registro del pago.',
        },
      ],
      previewType: 'compras' as const,
    },
  ];

  const currentFeature = (featureTabs[activeFeatureTab] ?? featureTabs[0])!;

  const faqs = [
    {
      q: '¿Los jugadores necesitan descargar una app para reservar?',
      a: 'No es obligatorio. Pueden reservar directamente desde el navegador de su teléfono o computadora en menos de 30 segundos, o guardar la aplicación en su pantalla de inicio como App Web.',
    },
    {
      q: '¿Cómo evita MatchGo las dobles reservas?',
      a: 'El motor de disponibilidad trabaja con bloqueos atómicos en tiempo real. Cuando un jugador o recepcionista selecciona una cancha, queda bloqueada al instante para el resto.',
    },
    {
      q: '¿Puedo configurar señas online y cobros en el club?',
      a: 'Sí, totalmente. Podés exigir el 100%, una seña parcial mediante Mercado Pago/Transferencia o habilitar el pago completo en recepción al presentarse.',
    },
    {
      q: '¿Cuánto tiempo lleva poner en marcha mi club?',
      a: 'Menos de 24 horas. Nuestro equipo te ayuda a cargar tus canchas, horarios, tarifas y abonados para que arranques a operar sin interrumpir tu día.',
    },
    {
      q: '¿El software maneja también profesores y clases?',
      a: 'Sí, incluye módulo de profesores, clases grupales o individuales, y cálculo automático de honorarios y cobros por alumno.',
    },
  ];

  return (
    <div ref={landingContainerRef} className="mg-landing">
      {/* ===== NAV BAR (Warm Bone & MatchGo Branding) ===== */}
      <header className="nav-bar">
        <div className="container">
          <div className="nav-content flex items-center justify-between">
            {/* Logo oficial de MatchGo */}
            <Link to="/" className="flex items-center">
              <img
                src="/matchgo_logo.svg"
                alt="MatchGo"
                className="h-9 sm:h-11 md:h-12 w-auto object-contain transition-transform hover:scale-105"
              />
            </Link>

            {/* Acciones a la derecha: Botón verde para clubes + Perfil de Jugador */}
            <div className="nav-actions flex items-center gap-2 sm:gap-4">
              {/* Botón verde para clubes o ir a panel si ya es admin */}
              {user ? (
                <Link
                  to="/app"
                  className="bg-[#00B050] hover:bg-[#009243] text-white font-bold text-xs sm:text-sm px-3 sm:px-5 py-2 sm:py-2.5 rounded-full shadow-sm hover:shadow-md transition-all flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  <Building2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Mi Panel de Gestión</span>
                  <span className="sm:hidden">Mi Club</span>
                </Link>
              ) : (
                <Link
                  to="/login"
                  className="bg-[#00B050] hover:bg-[#009243] text-white font-bold text-xs sm:text-sm px-3 sm:px-5 py-2 sm:py-2.5 rounded-full shadow-sm hover:shadow-md transition-all flex items-center gap-1.5 whitespace-nowrap cursor-pointer"
                >
                  <Building2 className="w-3.5 h-3.5 hidden xs:inline" />
                  <span className="hidden sm:inline">Software para clubes</span>
                  <span className="sm:hidden">Clubes</span>
                </Link>
              )}

              {/* Apartado de Jugador con Avatar, Badge y Menú Desplegable */}
              <PlayerNavDropdown />
            </div>
          </div>
        </div>
      </header>

      {/* ===== HERO SECTION (Full Background Slider with Real Assets) ===== */}
      <section className="hero-section">
        {/* Dynamic Background Slideshow (Real Photos from /assets/) */}
        <div className="hero-bg-container">
          {courtShowcasePhotos.map((photo, idx) => (
            <div
              key={photo.url}
              className={`hero-bg-slide ${activePhotoIdx === idx ? 'active' : ''}`}
              style={{ backgroundImage: `url(${photo.url})` }}
            />
          ))}
          <div className="hero-bg-overlay" />
        </div>

        <div className="container relative z-10 py-12">
          <div className="max-w-3xl mb-8">
            <Link ref={heroBadgeRef}
              to={user ? "/app" : "/login"}
              className="inline-flex items-center gap-2 px-4 py-1.5 rounded-full bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/20 hover:border-emerald-400/50 text-[#00FF87] text-xs font-bold uppercase tracking-wider mb-6 shadow-sm transition-all cursor-pointer group"
            >
              <Sparkles className="h-3.5 w-3.5 text-emerald-400 group-hover:scale-110 transition-transform" />
              <span>{user ? "Acceder a mi Software de Club" : "Portal de Reservas & Software para Clubes"}</span>
              <ArrowRight className="h-3 w-3 text-emerald-400 opacity-80 group-hover:translate-x-0.5 transition-transform" />
            </Link>

            <h1 ref={heroTitleRef} className="hero-title-emerald">
              Reserva tu cancha <br />
              <span className="hero-title-highlight">al instante</span>
            </h1>

            <p ref={heroSubtitleRef} className="hero-subtitle">
              Explorá las canchas disponibles en tu ciudad y en tiempo real.
            </p>
          </div>

          {/* Floating Search Bar (Idéntico a la captura) */}
          <div ref={heroSearchBarRef} className="floating-search-bar">
            {/* 1. Buscar Ciudad */}
            <div className="search-item">
              <MapPin className="search-item-icon h-4 w-4 text-emerald-600" />
              <div className="w-full">
                <p className="text-[10px] uppercase font-bold text-slate-400 leading-none mb-0.5">Buscar Ciudad</p>
                <select
                  value={selectedCity}
                  onChange={(e) => {
                    const newCity = e.target.value;
                    setSelectedCity(newCity);
                    const sports = getDeportesPorCiudad(newCity);
                    if (sports.length > 0 && !sports.some((s) => s.id === selectedSport) && sports[0]) {
                      setSelectedSport(sports[0].id);
                    }
                  }}
                  className="bg-transparent font-bold text-xs sm:text-sm text-slate-800 outline-none cursor-pointer w-full"
                >
                  {ciudades.map((ciudad) => (
                    <option key={ciudad} value={ciudad}>
                      {ciudad}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="search-divider" />

            {/* 2. Elige Deporte (Limpio sin iconos cuadrados extraños) */}
            <div className="search-item">
              <Trophy className="search-item-icon h-4 w-4 text-emerald-600" />
              <div className="w-full">
                <p className="text-[10px] uppercase font-bold text-slate-400 leading-none mb-0.5">Elige deporte</p>
                <select
                  value={selectedSport}
                  onChange={(e) => setSelectedSport(e.target.value)}
                  className="bg-transparent font-bold text-xs sm:text-sm text-slate-800 outline-none cursor-pointer w-full"
                >
                  {sportsForCity.map((dep) => (
                    <option key={dep.id} value={dep.id}>
                      {dep.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="search-divider" />

            {/* 3. Fecha */}
            <div className="search-item">
              <Calendar className="search-item-icon h-4 w-4 text-emerald-600" />
              <div className="w-full">
                <p className="text-[10px] uppercase font-bold text-slate-400 leading-none mb-0.5">Fecha</p>
                <select
                  value={selectedDateISO}
                  onChange={(e) => setSelectedDateISO(e.target.value)}
                  className="bg-transparent font-bold text-xs sm:text-sm text-slate-800 outline-none cursor-pointer w-full"
                >
                  {dateOptions.map((opt) => (
                    <option key={opt.iso} value={opt.iso}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="search-divider" />

            {/* 4. Horario */}
            <div className="search-item">
              <Clock className="search-item-icon h-4 w-4 text-emerald-600" />
              <div className="w-full">
                <p className="text-[10px] uppercase font-bold text-slate-400 leading-none mb-0.5">Horario</p>
                <select
                  value={selectedTime}
                  onChange={(e) => {
                    setSelectedTime(e.target.value);
                    setActiveSlot(e.target.value.replace('hs', ''));
                  }}
                  className="bg-transparent font-bold text-xs sm:text-sm text-slate-800 outline-none cursor-pointer w-full"
                >
                  <option value="10:00hs">10:00hs</option>
                  <option value="11:30hs">11:30hs</option>
                  <option value="14:30hs">14:30hs</option>
                  <option value="16:00hs">16:00hs</option>
                  <option value="18:00hs">18:00hs</option>
                  <option value="19:30hs">19:30hs</option>
                  <option value="21:00hs">21:00hs</option>
                  <option value="22:30hs">22:30hs</option>
                </select>
              </div>
            </div>

            {/* 5. Botón de Acción con efecto Shimmer */}
            <button
              type="button"
              onClick={() => {
                const dateLabel = dateOptions.find((d) => d.iso === selectedDateISO)?.label || selectedDateISO;
                navigate(`/buscar?ciudad=${encodeURIComponent(selectedCity)}&deporte=${encodeURIComponent(selectedSport)}&fecha=${encodeURIComponent(selectedDateISO)}&fechaLabel=${encodeURIComponent(dateLabel)}&hora=${encodeURIComponent(selectedTime)}`);
              }}
              className="btn-search-action active shimmer-effect cursor-pointer"
            >
              <Search className="h-4 w-4" />
              <span>Buscar canchas</span>
            </button>
          </div>

          {/* Selector interactivo de fondo en el Hero */}
          <div ref={heroTagsRef} className="flex flex-wrap items-center gap-2 pt-2">
            <span className="text-xs font-bold text-slate-300 uppercase tracking-wider mr-1">
              📸 Complejos en vivo:
            </span>
            {courtShowcasePhotos.map((photo, idx) => (
              <button
                key={photo.url}
                type="button"
                onClick={() => setActivePhotoIdx(idx)}
                className={`text-xs font-bold px-3.5 py-1.5 rounded-full transition-all cursor-pointer backdrop-blur-md ${
                  activePhotoIdx === idx
                    ? 'bg-[#00A859] text-white shadow-lg shadow-emerald-500/30 ring-2 ring-emerald-400/40'
                    : 'bg-white/10 text-slate-200 hover:bg-white/20 hover:text-white border border-white/10'
                }`}
              >
                {photo.tag}
              </button>
            ))}
          </div>
        </div>
      </section>

      {/* ===== CLUBES QUE CONFÍAN ===== */}
      <section className="section-light !py-12">
        <div className="container">
          <div className="text-center max-w-3xl mx-auto mb-8">
            <span className="pill-badge mb-3">Confían en nosotros</span>
            <h2 className="section-title !text-2xl sm:!text-3xl">
              Clubes que ya gestionan todo con MatchGo
            </h2>
          </div>

          {/* Barra única con todos los logos */}
          <div className="mx-auto max-w-5xl rounded-2xl border border-[#E2DDD1] bg-white px-6 py-8 sm:px-12 sm:py-10 shadow-sm">
            <div className="flex flex-wrap items-center justify-center gap-x-10 gap-y-6 sm:gap-x-14">
              {clubesFidelidad.map((club, idx) => (
                <div key={club.nombre} className="flex items-center gap-10 sm:gap-14">
                  {idx > 0 && (
                    <span className="hidden sm:block h-10 w-px bg-[#E2DDD1]" aria-hidden />
                  )}
                  {club.logo ? (
                    <img
                      src={club.logo}
                      alt={`Logo ${club.nombre}`}
                      className="h-14 sm:h-20 w-auto max-w-[180px] sm:max-w-[220px] object-contain"
                    />
                  ) : (
                    <span
                      className={`font-black tracking-tight text-lg sm:text-2xl whitespace-nowrap ${club.claseTexto}`}
                    >
                      {club.nombre}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      </section>

      {/* ===== DISPONIBILIDAD EN VIVO & GRILLA DEL DÍA ===== */}
      <section ref={liveSectionRef} className="section-light py-16">
        <div className="container">
          <div className="text-center max-w-3xl mx-auto mb-12 gsap-reveal-header">
            <span className="pill-badge mb-3">
              <span className="w-2 h-2 rounded-full bg-[#00A859] animate-pulse" />
              Grilla Operativa en Tiempo Real
            </span>
            <h2 className="section-title">
              Elegí tu horario y reservá al instante
            </h2>
            <p className="section-desc mx-auto">
              Visualizá turnos libres, fijos y clases en vivo en Salta y los principales clubes del país.
            </p>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
            {/* Left: Grilla del día interactiva */}
            <div className="lg:col-span-7">
              <div className="grilla-simulator p-6">
                <div className="flex items-center justify-between pb-4 border-b border-slate-100 mb-6">
                  <div>
                    <span className="pill-badge mb-1">
                      <span className="w-2 h-2 rounded-full bg-[#00A859] animate-pulse" />
                      Disponibilidad en Vivo ({selectedCity})
                    </span>
                    <h4 className="font-extrabold text-base text-slate-900">
                      Club Central Padel · {selectedDateLabel}
                    </h4>
                  </div>
                  <span className="text-xs font-semibold px-3 py-1 rounded-lg bg-slate-100 text-slate-600">
                    4 Canchas Activas
                  </span>
                </div>

                {/* Slots Grid */}
                <div className="space-y-3">
                  <div className="grid grid-cols-4 gap-2">
                    <div className="text-xs font-bold text-slate-400 text-center">Cancha 1</div>
                    <div className="text-xs font-bold text-slate-400 text-center">Cancha 2</div>
                    <div className="text-xs font-bold text-slate-400 text-center">Cancha 3</div>
                    <div className="text-xs font-bold text-slate-400 text-center">Cancha 4</div>
                  </div>

                  <div className="grid grid-cols-4 gap-2">
                    <button
                      type="button"
                      onClick={() => setActiveSlot('18:00')}
                      className={`slot-pill disponible ${activeSlot === '18:00' ? 'active' : ''}`}
                    >
                      18:00
                    </button>
                    <div className="slot-pill ocupado">18:00</div>
                    <button
                      type="button"
                      onClick={() => setActiveSlot('18:00')}
                      className={`slot-pill disponible ${activeSlot === '18:00' ? 'active' : ''}`}
                    >
                      18:00
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveSlot('18:00')}
                      className={`slot-pill disponible ${activeSlot === '18:00' ? 'active' : ''}`}
                    >
                      18:00
                    </button>
                  </div>

                  <div className="grid grid-cols-4 gap-2">
                    <button
                      type="button"
                      onClick={() => setActiveSlot('19:30')}
                      className={`slot-pill disponible ${activeSlot === '19:30' ? 'active' : ''}`}
                    >
                      19:30
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveSlot('19:30')}
                      className={`slot-pill disponible ${activeSlot === '19:30' ? 'active' : ''}`}
                    >
                      19:30
                    </button>
                    <div className="slot-pill ocupado">19:30</div>
                    <button
                      type="button"
                      onClick={() => setActiveSlot('19:30')}
                      className={`slot-pill disponible ${activeSlot === '19:30' ? 'active' : ''}`}
                    >
                      19:30
                    </button>
                  </div>

                  <div className="grid grid-cols-4 gap-2">
                    <div className="slot-pill ocupado">21:00</div>
                    <button
                      type="button"
                      onClick={() => setActiveSlot('21:00')}
                      className={`slot-pill disponible ${activeSlot === '21:00' ? 'active' : ''}`}
                    >
                      21:00
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveSlot('21:00')}
                      className={`slot-pill disponible ${activeSlot === '21:00' ? 'active' : ''}`}
                    >
                      21:00
                    </button>
                    <div className="slot-pill ocupado">21:00</div>
                  </div>
                </div>

                <div className="mt-6 pt-4 border-t border-slate-100 flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs text-slate-500 font-medium">
                    <span className="w-2.5 h-2.5 rounded-full bg-[#00A859]" /> Franja de 90 min disponible
                  </div>
                  <Link
                    to="/player"
                    className="text-xs font-bold text-[#00A859] hover:underline flex items-center gap-1"
                  >
                    Confirmar en 1 click <ArrowRight className="h-3 w-3" />
                  </Link>
                </div>
              </div>
            </div>

            {/* Right: Quick Features Cards */}
            <div className="lg:col-span-5 space-y-4">
              <div className="athletic-card border-[#A7F3D0]">
                <div className="flex items-start justify-between">
                  <div>
                    <p className="text-xs font-bold text-[#008F4C] uppercase tracking-wider mb-1">
                      Cero Doble Reserva
                    </p>
                    <h4 className="text-lg font-black text-slate-900">
                      Bloqueo Atómico Anti-Overbooking
                    </h4>
                    <p className="text-xs text-slate-600 mt-1">
                      Al seleccionar una cancha, se bloquea en tiempo real para todos los demás jugadores.
                    </p>
                  </div>
                  <div className="p-3 bg-emerald-50 text-[#00A859] rounded-xl shadow-sm">
                    <ShieldCheck className="h-6 w-6" />
                  </div>
                </div>
              </div>

              <div className="athletic-card">
                <div className="flex items-start justify-between">
                  <div>
                    <p className="text-xs font-bold text-blue-600 uppercase tracking-wider mb-1">
                      Cuenta del Turno
                    </p>
                    <h4 className="text-lg font-black text-slate-900">
                      Split Exacto 4 Jugadores
                    </h4>
                    <p className="text-xs text-slate-600 mt-1">
                      Cargá bebidas y pelotas y repartí la cuenta entre los integrantes al instante.
                    </p>
                  </div>
                  <div className="p-3 bg-blue-50 text-blue-600 rounded-xl">
                    <Users className="h-6 w-6" />
                  </div>
                </div>
              </div>

              <div className="athletic-card">
                <div className="flex items-start justify-between">
                  <div>
                    <p className="text-xs font-bold text-amber-600 uppercase tracking-wider mb-1">
                      Cierre de Caja
                    </p>
                    <h4 className="text-lg font-black text-slate-900">
                      Arqueo Diario en 1 Click
                    </h4>
                    <p className="text-xs text-slate-600 mt-1">
                      Control estricto de efectivo, transferencias y trazabilidad de ingresos.
                    </p>
                  </div>
                  <div className="p-3 bg-amber-50 text-amber-600 rounded-xl">
                    <BarChart3 className="h-6 w-6" />
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ===== GSAP KINETIC SCROLL REVEAL (Bone Theme) ===== */}
      <section id="experiencia">
        <PadelScrollReveal />
      </section>

      {/* ===== INTERACTIVE MATCH BILL SPLIT DEMO ===== */}
      <section ref={splitSectionRef} className="section-pearl">
        <div className="container">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-12 items-center">
            <div className="lg:col-span-6 space-y-6 split-text-col">
              <span className="pill-badge">
                <UtensilsCrossed className="h-3.5 w-3.5" />
                Innovación Única
              </span>
              <h2 className="section-title">
                La cuenta del turno como en un restaurante
              </h2>
              <p className="section-desc">
                Se terminaron los cálculos a mano en el mostrador. Cargá el alquiler de la cancha,
                las bebidas frías y los tubos de pelotas en una sola cuenta compartida que se divide sola.
              </p>

              <div className="space-y-3 pt-2">
                <div className="flex items-center gap-3 text-sm font-semibold text-slate-700">
                  <CheckCircle2 className="h-5 w-5 text-[#00A859] shrink-0" />
                  <span>Suma alquiler base + consumos de buffet al mismo ticket</span>
                </div>
                <div className="flex items-center gap-3 text-sm font-semibold text-slate-700">
                  <CheckCircle2 className="h-5 w-5 text-[#00A859] shrink-0" />
                  <span>Cada jugador paga su parte con el medio de pago que elija</span>
                </div>
                <div className="flex items-center gap-3 text-sm font-semibold text-slate-700">
                  <CheckCircle2 className="h-5 w-5 text-[#00A859] shrink-0" />
                  <span>Fijación de cuota y redistribución automática si alguien paga de menos</span>
                </div>
              </div>
            </div>

            {/* Interactive Simulator Card */}
            <div className="lg:col-span-6 split-card-col">
              <div className="athletic-card p-6 border-2 border-emerald-500/20">
                <div className="flex items-center justify-between pb-4 border-b border-slate-100 mb-6">
                  <div>
                    <span className="text-xs font-bold text-slate-400 uppercase">Simulador en Vivo</span>
                    <h3 className="text-lg font-black text-slate-900">Partido Central · 19:30hs</h3>
                  </div>
                  <div className="text-right">
                    <span className="text-xs font-bold text-slate-400">Total a cobrar</span>
                    <p className="text-2xl font-black text-[#00A859] tabular-nums">
                      ${totalMatchBill.toLocaleString('es-AR')}
                    </p>
                  </div>
                </div>

                {/* Interactive Controls */}
                <div className="space-y-4 mb-6">
                  <div className="flex items-center justify-between bg-[#FAF9F5] p-3 rounded-xl border border-[#E2DDD1]">
                    <div>
                      <p className="text-xs font-bold text-slate-800">Alquiler Cancha (90 min)</p>
                      <p className="text-[11px] text-slate-500">Tarifa Tarde/Noche</p>
                    </div>
                    <span className="font-extrabold text-sm text-slate-900">$36.000</span>
                  </div>

                  <div className="flex items-center justify-between bg-[#FAF9F5] p-3 rounded-xl border border-[#E2DDD1]">
                    <div>
                      <p className="text-xs font-bold text-slate-800">Bebidas Isotónicas ($2.500 c/u)</p>
                      <p className="text-[11px] text-slate-500">{beverageCount} botellas agregadas</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setBeverageCount(Math.max(0, beverageCount - 1))}
                        className="w-7 h-7 rounded-lg bg-white border border-slate-300 font-black text-sm flex items-center justify-center hover:bg-slate-100"
                      >
                        -
                      </button>
                      <span className="w-6 text-center font-bold text-sm">{beverageCount}</span>
                      <button
                        type="button"
                        onClick={() => setBeverageCount(beverageCount + 1)}
                        className="w-7 h-7 rounded-lg bg-[#00A859] text-white font-black text-sm flex items-center justify-center hover:bg-[#008f4c]"
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="flex items-center justify-between bg-[#FAF9F5] p-3 rounded-xl border border-[#E2DDD1]">
                    <div>
                      <p className="text-xs font-bold text-slate-800">Tubo de Pelotas ($4.500 c/u)</p>
                      <p className="text-[11px] text-slate-500">{ballCount} tubos nuevos</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setBallCount(Math.max(0, ballCount - 1))}
                        className="w-7 h-7 rounded-lg bg-white border border-slate-300 font-black text-sm flex items-center justify-center hover:bg-slate-100"
                      >
                        -
                      </button>
                      <span className="w-6 text-center font-bold text-sm">{ballCount}</span>
                      <button
                        type="button"
                        onClick={() => setBallCount(ballCount + 1)}
                        className="w-7 h-7 rounded-lg bg-[#00A859] text-white font-black text-sm flex items-center justify-center hover:bg-[#008f4c]"
                      >
                        +
                      </button>
                    </div>
                  </div>
                </div>

                {/* 4 Players Split Result */}
                <div className="bg-emerald-50/70 rounded-2xl p-4 border border-[#A7F3D0]">
                  <div className="flex items-center justify-between mb-3">
                    <span className="text-xs font-bold text-[#008F4C] uppercase">
                      División por Jugador (4 participantes)
                    </span>
                    <span className="text-lg font-black text-[#00A859] tabular-nums">
                      ${perPlayerBill.toLocaleString('es-AR')} <span className="text-xs font-medium text-slate-600">/ c/u</span>
                    </span>
                  </div>

                  <div className="grid grid-cols-4 gap-2">
                    {['Jugador 1', 'Jugador 2', 'Jugador 3', 'Jugador 4'].map((j, i) => (
                      <div key={j} className="bg-white p-2.5 rounded-xl text-center shadow-sm border border-emerald-100">
                        <div className="w-7 h-7 mx-auto rounded-full bg-emerald-100 text-[#00A859] font-black text-xs flex items-center justify-center mb-1">
                          {i + 1}
                        </div>
                        <p className="text-[10px] font-bold text-slate-700 truncate">{j}</p>
                        <p className="text-[11px] font-extrabold text-[#00A859] tabular-nums">
                          ${perPlayerBill.toLocaleString('es-AR')}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ===== FEATURE TABS (Dynamic Previews per Feature) ===== */}
      <section ref={featuresSectionRef} id="funcionalidades" className="section-light">
        <div className="container">
          <div className="text-center max-w-3xl mx-auto mb-14 features-header">
            <span className="pill-badge mb-3">Módulos Especializados</span>
            <h2 className="section-title">
              Todo lo que necesita un club en una sola pantalla
            </h2>
            <p className="section-desc mx-auto">
              Diseñado exclusivamente para el ritmo de juego del pádel y tenis, donde cada minuto de cancha cuenta.
            </p>
          </div>

          {/* Tab Navigation */}
          <div className="flex flex-wrap justify-center gap-2 mb-12">
            {featureTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveFeatureTab(tab.id)}
                className={`feature-tab-pill px-5 py-3 rounded-full font-bold text-xs sm:text-sm transition-all cursor-pointer ${
                  activeFeatureTab === tab.id
                    ? 'bg-[#00A859] text-white shadow-lg shadow-emerald-500/25'
                    : 'bg-white text-slate-700 border border-[#E2DDD1] hover:bg-[#ECE8DE]'
                }`}
              >
                {tab.badge}
              </button>
            ))}
          </div>

          {/* Active Tab Content Card */}
          <div className="athletic-card max-w-5xl mx-auto p-8 lg:p-12 border border-[#E2DDD1]">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
              {/* Left Column: Descriptions & Bullets */}
              <div className="lg:col-span-6 space-y-5">
                <span className="pill-badge">{currentFeature.badge}</span>
                <h3 className="text-2xl sm:text-3xl font-black text-slate-900">
                  {currentFeature.title}
                </h3>
                <p className="text-sm sm:text-base text-slate-600">
                  {currentFeature.desc}
                </p>

                <div className="space-y-3 pt-2">
                  {currentFeature.bullets.map((b) => (
                    <div key={b.title} className="flex items-start gap-3">
                      <CheckCircle2 className="h-5 w-5 text-[#00A859] shrink-0 mt-0.5" />
                      <div>
                        <p className="text-sm font-bold text-slate-900">{b.title}</p>
                        <p className="text-xs text-slate-500">{b.desc}</p>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Right Column: DYNAMIC PREVIEW TAILORED TO THE ACTIVE TAB */}
              <div ref={previewCardRef} className="lg:col-span-6">
                {/* 1. MOCKUP PARA GRILLA EN VIVO */}
                {currentFeature.previewType === 'grilla' && (
                  <div className="bg-[#FAF9F5] rounded-2xl p-5 border border-[#E2DDD1] shadow-inner space-y-3">
                    <div className="flex items-center justify-between pb-3 border-b border-[#E2DDD1]">
                      <div className="flex items-center gap-2">
                        <Layers className="h-4 w-4 text-[#00A859]" />
                        <span className="text-xs font-bold text-slate-800">Grilla Operativa · 4 Canchas</span>
                      </div>
                      <span className="text-[11px] font-extrabold px-2.5 py-0.5 rounded-full bg-emerald-100 text-[#008F4C]">
                        Anti-Solapamiento Activo
                      </span>
                    </div>

                    <div className="space-y-2">
                      <div className="bg-white p-3 rounded-xl border border-emerald-200 shadow-sm flex items-center justify-between">
                        <div>
                          <div className="flex items-center gap-1.5 mb-0.5">
                            <span className="w-2 h-2 rounded-full bg-[#00A859]" />
                            <p className="text-xs font-black text-slate-900">Cancha 1 (Cristal Pro) · 18:00 a 19:30</p>
                          </div>
                          <p className="text-[11px] text-slate-500">Turno Fijo: Agustín Álvarez · 4 Jugadores</p>
                        </div>
                        <span className="text-[11px] font-black px-2 py-0.5 rounded bg-emerald-50 text-[#00A859]">
                          PAGADO
                        </span>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-blue-200 shadow-sm flex items-center justify-between">
                        <div>
                          <div className="flex items-center gap-1.5 mb-0.5">
                            <span className="w-2 h-2 rounded-full bg-blue-500" />
                            <p className="text-xs font-black text-slate-900">Cancha 2 · 19:30 a 21:00</p>
                          </div>
                          <p className="text-[11px] text-slate-500">Clase Particular: Prof. Martín</p>
                        </div>
                        <span className="text-[11px] font-black px-2 py-0.5 rounded bg-blue-50 text-blue-600">
                          SEÑADO $10.000
                        </span>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-amber-200 shadow-sm flex items-center justify-between">
                        <div>
                          <div className="flex items-center gap-1.5 mb-0.5">
                            <span className="w-2 h-2 rounded-full bg-amber-500" />
                            <p className="text-xs font-black text-slate-900">Cancha 3 · 21:00 a 22:30</p>
                          </div>
                          <p className="text-[11px] text-slate-500">Reserva Web App · Rodrigo Díaz</p>
                        </div>
                        <span className="text-[11px] font-black px-2 py-0.5 rounded bg-amber-50 text-amber-600">
                          EN JUEGO
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {/* 2. MOCKUP PARA DIVISIÓN DE PAGOS */}
                {currentFeature.previewType === 'cuenta' && (
                  <div className="bg-[#FAF9F5] rounded-2xl p-5 border border-[#E2DDD1] shadow-inner space-y-3">
                    <div className="flex items-center justify-between pb-3 border-b border-[#E2DDD1]">
                      <div className="flex items-center gap-2">
                        <Receipt className="h-4 w-4 text-[#00A859]" />
                        <span className="text-xs font-bold text-slate-800">Cuenta Turno #148 · Cancha 2</span>
                      </div>
                      <span className="text-xs font-black text-[#00A859]">Total: $50.500</span>
                    </div>

                    <div className="space-y-2 text-xs">
                      <div className="bg-white p-2.5 rounded-xl border border-slate-200 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <div className="w-6 h-6 rounded-full bg-emerald-100 text-[#00A859] font-bold flex items-center justify-center text-[10px]">1</div>
                          <div>
                            <p className="font-bold text-slate-800">Agustín (Titular)</p>
                            <p className="text-[10px] text-slate-400">Efectivo</p>
                          </div>
                        </div>
                        <span className="font-bold text-[#00A859] bg-emerald-50 px-2 py-0.5 rounded text-[11px]">Pagó $12.625</span>
                      </div>

                      <div className="bg-white p-2.5 rounded-xl border border-slate-200 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <div className="w-6 h-6 rounded-full bg-emerald-100 text-[#00A859] font-bold flex items-center justify-center text-[10px]">2</div>
                          <div>
                            <p className="font-bold text-slate-800">Matías</p>
                            <p className="text-[10px] text-slate-400">Transferencia</p>
                          </div>
                        </div>
                        <span className="font-bold text-[#00A859] bg-emerald-50 px-2 py-0.5 rounded text-[11px]">Pagó $12.625</span>
                      </div>

                      <div className="bg-white p-2.5 rounded-xl border border-amber-200 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <div className="w-6 h-6 rounded-full bg-amber-100 text-amber-700 font-bold flex items-center justify-center text-[10px]">3</div>
                          <div>
                            <p className="font-bold text-slate-800">Lucas</p>
                            <p className="text-[10px] text-slate-400">Mercado Pago</p>
                          </div>
                        </div>
                        <span className="font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded text-[11px]">Debe $12.625</span>
                      </div>

                      <div className="bg-white p-2.5 rounded-xl border border-slate-200 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <div className="w-6 h-6 rounded-full bg-blue-100 text-blue-700 font-bold flex items-center justify-center text-[10px]">4</div>
                          <div>
                            <p className="font-bold text-slate-800">Rodrigo</p>
                            <p className="text-[10px] text-slate-400">Pagó consumos extra</p>
                          </div>
                        </div>
                        <span className="font-bold text-blue-700 bg-blue-50 px-2 py-0.5 rounded text-[11px]">Cuota Fijada</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* 3. MOCKUP PARA FINANZAS & EERR */}
                {currentFeature.previewType === 'finanzas' && (
                  <div className="bg-[#FAF9F5] rounded-2xl p-5 border border-[#E2DDD1] shadow-inner space-y-3">
                    <div className="flex items-center justify-between pb-3 border-b border-[#E2DDD1]">
                      <div className="flex items-center gap-2">
                        <TrendingUp className="h-4 w-4 text-[#00A859]" />
                        <span className="text-xs font-bold text-slate-800">Estado de Resultados Devengado</span>
                      </div>
                      <span className="text-[11px] font-extrabold text-[#008F4C] bg-emerald-100 px-2 py-0.5 rounded-full">
                        Margen +38.4%
                      </span>
                    </div>

                    <div className="space-y-2.5">
                      <div className="bg-white p-3 rounded-xl border border-slate-200">
                        <div className="flex justify-between text-xs font-bold text-slate-800 mb-1">
                          <span>Alquiler de Canchas (62%)</span>
                          <span>$2.480.000</span>
                        </div>
                        <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                          <div className="bg-[#00A859] h-full rounded-full" style={{ width: '62%' }} />
                        </div>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-slate-200">
                        <div className="flex justify-between text-xs font-bold text-slate-800 mb-1">
                          <span>Buffet & Bebidas (24%)</span>
                          <span>$980.000</span>
                        </div>
                        <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                          <div className="bg-blue-500 h-full rounded-full" style={{ width: '24%' }} />
                        </div>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-slate-200">
                        <div className="flex justify-between text-xs font-bold text-slate-800 mb-1">
                          <span>Clases & Profesores (14%)</span>
                          <span>$540.000</span>
                        </div>
                        <div className="w-full bg-slate-100 h-2 rounded-full overflow-hidden">
                          <div className="bg-amber-500 h-full rounded-full" style={{ width: '14%' }} />
                        </div>
                      </div>

                      <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between text-xs font-bold text-[#008F4C]">
                        <span className="flex items-center gap-1.5">
                          <Wallet className="h-4 w-4" /> Arqueo de Caja del Día
                        </span>
                        <span>$0.00 Diferencia (Cuadrado)</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* 4. MOCKUP PARA BUFFET & POS */}
                {currentFeature.previewType === 'buffet' && (
                  <div className="bg-[#FAF9F5] rounded-2xl p-5 border border-[#E2DDD1] shadow-inner space-y-3">
                    <div className="flex items-center justify-between pb-3 border-b border-[#E2DDD1]">
                      <div className="flex items-center gap-2">
                        <Package className="h-4 w-4 text-[#00A859]" />
                        <span className="text-xs font-bold text-slate-800">Mostrador POS & Control de Stock</span>
                      </div>
                      <span className="text-[11px] font-bold text-slate-500">Descuento en vivo</span>
                    </div>

                    <div className="space-y-2 text-xs">
                      <div className="bg-white p-3 rounded-xl border border-slate-200 flex items-center justify-between shadow-sm">
                        <div className="flex items-center gap-2.5">
                          <div className="p-1.5 rounded-lg bg-blue-50 text-blue-600 font-black">🥤</div>
                          <div>
                            <p className="font-bold text-slate-800">Gatorade Blue 500ml</p>
                            <p className="text-[11px] text-slate-500">Stock: 48 unidades</p>
                          </div>
                        </div>
                        <span className="font-black text-slate-900">$2.500</span>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-slate-200 flex items-center justify-between shadow-sm">
                        <div className="flex items-center gap-2.5">
                          <div className="p-1.5 rounded-lg bg-emerald-50 text-emerald-600 font-black">🎾</div>
                          <div>
                            <p className="font-bold text-slate-800">Tubo Bullpadel Gold x3</p>
                            <p className="text-[11px] text-slate-500">Stock: 16 unidades</p>
                          </div>
                        </div>
                        <span className="font-black text-slate-900">$4.500</span>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-rose-200 flex items-center justify-between shadow-sm">
                        <div className="flex items-center gap-2.5">
                          <div className="p-1.5 rounded-lg bg-rose-50 text-rose-600 font-black">⚡</div>
                          <div>
                            <p className="font-bold text-slate-800">Grip Wilson Pro Comfort</p>
                            <p className="text-[11px] text-rose-600 font-bold">⚠️ Stock bajo: 3 unidades</p>
                          </div>
                        </div>
                        <span className="font-black text-slate-900">$1.800</span>
                      </div>

                      <div className="p-2.5 rounded-xl bg-slate-900 text-white flex items-center justify-between text-xs font-bold">
                        <span>Ticket Mostrador: 2 Gatorades + 1 Tubo</span>
                        <span className="text-[#00A859] font-black">$9.500 [COBRAR]</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* 5. MOCKUP PARA CLASES & ALUMNOS */}
                {currentFeature.previewType === 'clases' && (
                  <div className="bg-[#FAF9F5] rounded-2xl p-5 border border-[#E2DDD1] shadow-inner space-y-3">
                    <div className="flex items-center justify-between pb-3 border-b border-[#E2DDD1]">
                      <div className="flex items-center gap-2">
                        <Users className="h-4 w-4 text-[#00A859]" />
                        <span className="text-xs font-bold text-slate-800">Clases de la Semana · Escuela Padel</span>
                      </div>
                      <span className="text-[11px] font-extrabold text-[#008F4C] bg-emerald-100 px-2 py-0.5 rounded-full">
                        12 alumnos activos
                      </span>
                    </div>

                    <div className="space-y-2 text-xs">
                      <div className="bg-white p-3 rounded-xl border border-slate-200 flex items-center justify-between shadow-sm">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-lg bg-emerald-50 text-[#00A859] flex items-center justify-center font-black text-[10px]">IN</div>
                          <div>
                            <p className="font-bold text-slate-800">Inicial · Martes y Jueves 18:00</p>
                            <p className="text-[11px] text-slate-500">Prof. Gilda · Cancha 3 · 6 alumnos</p>
                          </div>
                        </div>
                        <span className="font-black text-[#00A859]">Al día</span>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-slate-200 flex items-center justify-between shadow-sm">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center font-black text-[10px]">INT</div>
                          <div>
                            <p className="font-bold text-slate-800">Intermedio · Lunes y Miércoles 20:00</p>
                            <p className="text-[11px] text-slate-500">Prof. Martín · Cancha 1 · 8 alumnos</p>
                          </div>
                        </div>
                        <span className="font-black text-amber-600">2 cuotas pendientes</span>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-slate-200 flex items-center justify-between shadow-sm">
                        <div className="flex items-center gap-2.5">
                          <div className="w-8 h-8 rounded-lg bg-violet-50 text-violet-600 flex items-center justify-center font-black text-[10px]">AV</div>
                          <div>
                            <p className="font-bold text-slate-800">Avanzado · Sábados 10:00</p>
                            <p className="text-[11px] text-slate-500">Prof. externa · Cancha techada · 4 alumnos</p>
                          </div>
                        </div>
                        <span className="font-black text-[#00A859]">Al día</span>
                      </div>

                      <div className="p-2.5 rounded-xl bg-slate-900 text-white flex items-center justify-between text-xs font-bold">
                        <span>Cobro registrado: cuota Noviembre · Efectivo</span>
                        <span className="text-[#00A859] font-black">$45.000 ✓</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* 6. MOCKUP PARA TORNEOS & DESAFÍOS */}
                {currentFeature.previewType === 'torneos' && (
                  <div className="bg-[#FAF9F5] rounded-2xl p-5 border border-[#E2DDD1] shadow-inner space-y-3">
                    <div className="flex items-center justify-between pb-3 border-b border-[#E2DDD1]">
                      <div className="flex items-center gap-2">
                        <Trophy className="h-4 w-4 text-[#00A859]" />
                        <span className="text-xs font-bold text-slate-800">Copa MatchGo · Categoría 3ra</span>
                      </div>
                      <span className="text-[11px] font-extrabold text-amber-600 bg-amber-50 px-2 py-0.5 rounded-full">
                        En curso · Cuartos
                      </span>
                    </div>

                    <div className="space-y-2 text-xs">
                      <div className="bg-white p-3 rounded-xl border border-slate-200 shadow-sm">
                        <div className="flex items-center justify-between mb-2">
                          <p className="font-bold text-slate-800">Llaves · 8 parejas</p>
                          <span className="text-[10px] font-bold text-slate-400">Sábado 14:00</span>
                        </div>
                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between bg-emerald-50 rounded-lg px-2.5 py-1.5">
                            <span className="font-semibold text-slate-700">Álvarez / Paz</span>
                            <span className="font-black text-[#008F4C]">2 - 1</span>
                          </div>
                          <div className="flex items-center justify-between bg-rose-50 rounded-lg px-2.5 py-1.5">
                            <span className="font-semibold text-slate-700">Sosa / Luna</span>
                            <span className="font-black text-rose-600">0 - 2</span>
                          </div>
                        </div>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-blue-200 shadow-sm flex items-center justify-between">
                        <div className="flex items-center gap-2.5">
                          <div className="p-1.5 rounded-lg bg-blue-50 text-blue-600">
                            <Sparkles className="h-4 w-4" />
                          </div>
                          <div>
                            <p className="font-bold text-slate-800">Desafío 1v1 · Cancha 2</p>
                            <p className="text-[11px] text-slate-500">Martes 21:00 · Resultado pendiente</p>
                          </div>
                        </div>
                        <span className="font-black text-blue-600">ABIERTO</span>
                      </div>

                      <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 flex items-center justify-between text-xs font-bold text-[#008F4C]">
                        <span className="flex items-center gap-1.5">
                          <Trophy className="h-4 w-4" /> Premios: trofeos + cena para la final
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {/* 7. MOCKUP PARA TESORERÍA & CUENTAS */}
                {currentFeature.previewType === 'tesoreria' && (
                  <div className="bg-[#FAF9F5] rounded-2xl p-5 border border-[#E2DDD1] shadow-inner space-y-3">
                    <div className="flex items-center justify-between pb-3 border-b border-[#E2DDD1]">
                      <div className="flex items-center gap-2">
                        <Wallet className="h-4 w-4 text-[#00A859]" />
                        <span className="text-xs font-bold text-slate-800">Tesorería · Cuentas del Club</span>
                      </div>
                      <span className="text-[11px] font-bold text-slate-500">Hoy</span>
                    </div>

                    <div className="space-y-2 text-xs">
                      <div className="bg-white p-3 rounded-xl border border-slate-200 flex items-center justify-between shadow-sm">
                        <div>
                          <p className="font-bold text-slate-800">Caja Física</p>
                          <p className="text-[11px] text-slate-500">Efectivo del día · Arqueo abierto</p>
                        </div>
                        <span className="font-black text-[#00A859]">$1.240.000</span>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-slate-200 flex items-center justify-between shadow-sm">
                        <div>
                          <p className="font-bold text-slate-800">Mercado Pago</p>
                          <p className="text-[11px] text-slate-500">Billetera virtual · transferencias</p>
                        </div>
                        <span className="font-black text-slate-800">$860.500</span>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-slate-200 flex items-center justify-between shadow-sm">
                        <div>
                          <p className="font-bold text-slate-800">Banco Nación · CC</p>
                          <p className="text-[11px] text-slate-500">Cuenta corriente</p>
                        </div>
                        <span className="font-black text-slate-800">$2.315.000</span>
                      </div>

                      <div className="p-2.5 rounded-xl bg-slate-900 text-white flex items-center justify-between text-xs font-bold">
                        <span className="flex items-center gap-1.5">
                          <ArrowRight className="h-3.5 w-3.5" /> Transferencia · Caja → MP
                        </span>
                        <span className="text-[#00A859] font-black">-$150.000 · 12:40</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* 8. MOCKUP PARA PROVEEDORES & COMPRAS */}
                {currentFeature.previewType === 'compras' && (
                  <div className="bg-[#FAF9F5] rounded-2xl p-5 border border-[#E2DDD1] shadow-inner space-y-3">
                    <div className="flex items-center justify-between pb-3 border-b border-[#E2DDD1]">
                      <div className="flex items-center gap-2">
                        <Package className="h-4 w-4 text-[#00A859]" />
                        <span className="text-xs font-bold text-slate-800">Órdenes de Compra · Proveedores</span>
                      </div>
                      <span className="text-[11px] font-extrabold text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full">
                        2 pendientes
                      </span>
                    </div>

                    <div className="space-y-2 text-xs">
                      <div className="bg-white p-3 rounded-xl border border-amber-200 shadow-sm">
                        <div className="flex items-center justify-between mb-1">
                          <p className="font-bold text-slate-800">DeporSal · Pelotas Padel x10</p>
                          <span className="text-[10px] font-extrabold text-amber-600 bg-amber-50 px-2 py-0.5 rounded-full">EN CAMINO</span>
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-500">
                          <span>OC #034 · Entrega estimada: jueves</span>
                          <span className="font-bold text-slate-700">$185.000</span>
                        </div>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-slate-200 shadow-sm">
                        <div className="flex items-center justify-between mb-1">
                          <p className="font-bold text-slate-800">Bebidas del Valle · Gaseosas x24</p>
                          <span className="text-[10px] font-extrabold text-[#008F4C] bg-emerald-50 px-2 py-0.5 rounded-full">RECIBIDA</span>
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-500">
                          <span>OC #033 · Stock ingresado automáticamente</span>
                          <span className="font-bold text-slate-700">$96.000</span>
                        </div>
                      </div>

                      <div className="bg-white p-3 rounded-xl border border-rose-200 shadow-sm">
                        <div className="flex items-center justify-between mb-1">
                          <p className="font-bold text-slate-800">Insumos Padel · Grips x50</p>
                          <span className="text-[10px] font-extrabold text-rose-600 bg-rose-50 px-2 py-0.5 rounded-full">POR VENCER</span>
                        </div>
                        <p className="text-[11px] text-slate-500">Vence en 3 días · $72.000</p>
                      </div>

                      <div className="p-2.5 rounded-xl bg-slate-900 text-white flex items-center justify-between text-xs font-bold">
                        <span>Cuentas por pagar · Noviembre</span>
                        <span className="text-amber-400 font-black">$353.000</span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* ===== FAQ SECTION ===== */}
      <section ref={faqSectionRef} id="faq" className="section-light">
        <div className="container max-w-4xl">
          <div className="text-center mb-12">
            <span className="pill-badge mb-3">Dudas Frecuentes</span>
            <h2 className="section-title">Preguntas sobre MatchGo</h2>
          </div>

          <div className="space-y-3">
            {faqs.map((faq, idx) => {
              const isOpen = openFaq === idx;
              return (
                <div
                  key={faq.q}
                  className={`faq-item-card athletic-card p-5 cursor-pointer transition-all ${
                    isOpen ? 'border-[#00A859] shadow-md' : 'hover:border-slate-300'
                  }`}
                  onClick={() => setOpenFaq(isOpen ? null : idx)}
                >
                  <div className="flex items-center justify-between">
                    <h4 className="font-bold text-sm sm:text-base text-slate-900">{faq.q}</h4>
                    <ChevronDown
                      className={`h-5 w-5 text-slate-400 transition-transform ${
                        isOpen ? 'rotate-180 text-[#00A859]' : ''
                      }`}
                    />
                  </div>
                  {isOpen && (
                    <p className="text-xs sm:text-sm text-slate-600 mt-3 pt-3 border-t border-slate-100 leading-relaxed">
                      {faq.a}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      {/* ===== FOOTER (Warm Bone Theme) ===== */}
      <footer className="footer-light">
        <div className="container">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-8 mb-12">
            <div className="space-y-3">
              <Link to="/" className="inline-block mb-2">
                <img src="/matchgo_logo.svg" alt="MatchGo" className="h-10 sm:h-12 w-auto object-contain" />
              </Link>
              <p className="text-xs text-slate-500 leading-relaxed">
                Plataforma de gestión integral para clubes de pádel y tenis. Grilla en vivo, cuenta del turno, mostrador y finanzas.
              </p>
            </div>

            <div>
              <p className="text-xs font-bold uppercase text-slate-800 tracking-wider mb-3">Jugadores</p>
              <ul className="space-y-2 text-xs text-slate-500">
                <li><Link to="/player" className="hover:text-[#00A859]">Buscar Canchas</Link></li>
                <li><Link to="/player" className="hover:text-[#00A859]">Mis Reservas</Link></li>
                <li><Link to="/player" className="hover:text-[#00A859]">Dividir Cuenta</Link></li>
              </ul>
            </div>

            <div>
              <p className="text-xs font-bold uppercase text-slate-800 tracking-wider mb-3">Clubes</p>
              <ul className="space-y-2 text-xs text-slate-500">
                <li><Link to="/login" className="hover:text-[#00A859]">Software para Clubes</Link></li>
                <li><a href="#funcionalidades" className="hover:text-[#00A859]">Grilla & Turnos Fijos</a></li>
                <li><a href="#experiencia" className="hover:text-[#00A859]">Experiencia en Vivo</a></li>
              </ul>
            </div>

            <div>
              <p className="text-xs font-bold uppercase text-slate-800 tracking-wider mb-3">Contacto</p>
              <p className="text-xs text-slate-500 mb-2">Soporte para clubes en Salta, Argentina y Latinoamérica.</p>
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#00A859]">
                <span className="w-2 h-2 rounded-full bg-[#00A859] animate-pulse" /> Servidores 100% Operativos
              </span>
            </div>
          </div>

          <div className="pt-8 border-t border-[#E2DDD1] flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs text-slate-400">
            <span>© {new Date().getFullYear()} MatchGo Padel SaaS. Todos los derechos reservados.</span>
            <Link to="/privacidad" className="hover:text-[#00A859]">
              Política de Privacidad
            </Link>
          </div>
        </div>
      </footer>
      <WhatsAppFloatingButton />
    </div>
  );
}
