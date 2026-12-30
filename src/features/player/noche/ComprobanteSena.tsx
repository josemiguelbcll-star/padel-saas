import { useEffect, useState } from 'react';
import { useComprobantesReserva } from '../hooks/useComprobantesReserva';
import { DosLineas, Icono, TextoError } from './ui';
import { pesos } from './utils';

function useReloj(venceEn: string | null): number | null {
  const [ahora, setAhora] = useState(() => Date.now());
  useEffect(() => {
    if (!venceEn) return;
    const id = window.setInterval(() => setAhora(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [venceEn]);
  return venceEn ? Math.max(0, Math.floor((new Date(venceEn).getTime() - ahora) / 1000)) : null;
}

/** Alias, cuenta regresiva y subida. Se usa al reservar y en Mis partidos. */
export function ComprobanteSena({ reservaId, alias, monto, venceEn, onSubido }: {
  reservaId: number; alias: string | null; monto: number; venceEn: string | null; onSubido?: () => void;
}) {
  const { subir } = useComprobantesReserva(reservaId);
  const [copiado, setCopiado] = useState(false);
  const faltan = useReloj(venceEn);
  const vencio = faltan === 0;

  async function copiar() {
    if (!alias) return;
    try {
      await navigator.clipboard.writeText(alias);
      setCopiado(true);
    } catch {
      setCopiado(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {faltan !== null && (
        <div className="flex items-center gap-3.5 rounded-[20px] bg-noche-ambar px-[18px] py-4 text-noche-fondo">
          <span className="mgn-titulo text-[34px] leading-none tabular-nums" role="timer">
            {String(Math.floor(faltan / 60)).padStart(2, '0')}:{String(faltan % 60).padStart(2, '0')}
          </span>
          <span className="text-[15px] font-semibold leading-5">
            {vencio ? 'Se terminó el tiempo y el horario se liberó.' : 'para subir el comprobante. Después se libera el horario.'}
          </span>
        </div>
      )}
      <div className="flex items-center gap-3 rounded-[20px] bg-noche-panel py-4 pl-[18px] pr-4">
        <DosLineas a={<span className="break-all text-[18px]">{alias ?? 'Pedile el alias al club'}</span>} b={`Transferí ${pesos(monto)}${alias ? ' a este alias' : ''}`} />
        {alias && (
          <button type="button" onClick={() => void copiar()} className="min-h-[44px] rounded-full bg-noche-texto px-[18px] text-[15px] font-bold text-noche-fondo">
            {copiado ? 'Copiado' : 'Copiar'}
          </button>
        )}
      </div>
      {!vencio && (
        <label className="relative flex min-h-[170px] cursor-pointer flex-col items-center justify-center gap-2.5 rounded-[20px] border-2 border-dashed px-4 text-center focus-within:outline focus-within:outline-2" style={{ borderColor: '#8fa6db' }}>
          <Icono n="subir" size={34} className="text-noche-lima" />
          <span className="text-[18px] font-bold">{subir.isPending ? 'Subiendo...' : 'Subir comprobante'}</span>
          <span className="text-[14px] text-noche-tenue">Foto o PDF</span>
          <input type="file" className="sr-only" disabled={subir.isPending}
            accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf"
            onChange={(e) => {
              const archivo = e.target.files?.[0];
              e.target.value = '';
              if (archivo) subir.mutate(archivo, { onSuccess: () => onSubido?.() });
            }} />
        </label>
      )}
      {subir.error && <TextoError>{subir.error.message}</TextoError>}
    </div>
  );
}
