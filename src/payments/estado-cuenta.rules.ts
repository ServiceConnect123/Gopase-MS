/**
 * Estado de cuenta de un propietario: la regla ÚNICA de mora.
 *
 * La usan la lista de Pagos, el Inicio, el reporte al día, los deudores y los
 * recordatorios. Antes cada uno contaba distinto (el reporte solo miraba los
 * dos meses anteriores; los deudores, desde el último mes pagado y sin gracia).
 *
 * Regla:
 *  - Se cuentan TODOS los meses de administración vencidos desde el inicio de
 *    cobro del propietario (fecha de ingreso o, si no hay, el mes en que empezó
 *    a pagar). Sin inicio de cobro conocido se miran solo M-2, M-1 y el actual,
 *    como antes, y se marca `sinInicioCobro` para que la administración lo fije.
 *  - El mes en curso solo se exige pasada la gracia del conjunto.
 *  - Un mes con pago por confirmar no es mora: queda "en revisión".
 *  - Con un acuerdo de pago vigente, los meses que el acuerdo cubre no cuentan:
 *    queda "con acuerdo" o, si tiene una cuota vencida, "acuerdo con cuota
 *    vencida". Meses vencidos fuera del acuerdo lo dejan en mora.
 *  - Los cobros extra (tipos de recaudo) no entran aquí.
 *
 * Funciones puras (sin Firebase) para poder probarlas.
 */

import { MESES_MORA, MesMora } from './recordatorio-mora.rules';

export type EstadoCuenta = 'al_dia' | 'en_revision' | 'con_acuerdo' | 'acuerdo_vencido' | 'en_mora';

export interface AcuerdoVigente {
  /** Alguna cuota pasó su fecha + días de gracia sin pagarse ni reportarse. */
  cuotaVencida: boolean;
  /** Meses que el acuerdo deja cubiertos (no cuentan como mora). */
  mesesCubiertos: MesMora[];
}

export interface EntradaEstadoCuenta {
  /** Códigos mes a mes por año (los de la lista de Pagos: p, c, m, d, n). */
  codigosPorAnio: Record<number, string>;
  /** Primer mes que se cobra, como año * 12 + mes (0-11). */
  desdeIdx: number;
  hoy: Date;
  /** ¿Sigue la gracia del mes en curso? */
  graciaActiva: boolean;
  acuerdo?: AcuerdoVigente | null;
}

export interface ResultadoEstadoCuenta {
  estado: EstadoCuenta;
  /** true para al día, en revisión y con acuerdo (compatibilidad con `alDia`). */
  alDia: boolean;
  mesesMora: MesMora[];
  mesesRevision: MesMora[];
}

const idxMes = (m: { mes: string | number; anio: number }): number => {
  const i =
    typeof m.mes === 'number'
      ? m.mes
      : MESES_MORA.findIndex((x) => x.toLowerCase() === String(m.mes).trim().toLowerCase());
  return i < 0 ? -1 : Number(m.anio) * 12 + i;
};

/**
 * ¿Un mes sin pago ya está vencido? La MISMA regla para todas las pantallas
 * (Inicio del propietario, selector de meses, lista de Pagos, paz y salvo):
 * los meses pasados siempre; el mes en curso solo cuando terminó la gracia.
 * Los meses futuros nunca (se pueden adelantar).
 */
export function mesSinPagoVencido(idx: number, actualIdx: number, graciaActiva: boolean): boolean {
  if (idx < actualIdx) return true;
  if (idx === actualIdx) return !graciaActiva;
  return false;
}

export function evaluarEstadoCuenta(e: EntradaEstadoCuenta): ResultadoEstadoCuenta {
  const actual = e.hoy.getFullYear() * 12 + e.hoy.getMonth();
  const cubiertos = new Set((e.acuerdo?.mesesCubiertos || []).map(idxMes).filter((i) => i >= 0));
  const mesesMora: MesMora[] = [];
  const mesesRevision: MesMora[] = [];

  for (let idx = Math.max(0, e.desdeIdx); idx <= actual; idx++) {
    const anio = Math.floor(idx / 12);
    const i = idx % 12;
    const codigo = String(e.codigosPorAnio[anio] || '').charAt(i) || 'm';
    const mes = { mes: MESES_MORA[i], anio };
    if (codigo === 'n' || codigo === 'p') continue;
    if (codigo === 'c') { mesesRevision.push(mes); continue; }
    if (cubiertos.has(idx)) continue;
    // El mes en curso solo se cobra pasada la gracia.
    if (idx === actual && e.graciaActiva) continue;
    mesesMora.push(mes);
  }

  let estado: EstadoCuenta;
  if (e.acuerdo) {
    if (mesesMora.length) estado = 'en_mora';
    else if (e.acuerdo.cuotaVencida) estado = 'acuerdo_vencido';
    else estado = 'con_acuerdo';
  } else if (mesesMora.length) estado = 'en_mora';
  else if (mesesRevision.length) estado = 'en_revision';
  else estado = 'al_dia';

  return {
    estado,
    alDia: estado === 'al_dia' || estado === 'en_revision' || estado === 'con_acuerdo',
    mesesMora,
    mesesRevision,
  };
}

/** Cuota de un acuerdo, como la guarda la app. */
interface CuotaAcuerdo {
  fechaVencimiento?: string;
  estado?: string;
}

/**
 * Acuerdo vigente de un propietario a partir de los acuerdos guardados, o null.
 * Vigente = activo y aceptado (con el abono pagado, por confirmar, o alguna
 * cuota pagada). Misma regla de cuotas vencidas que la pantalla de Acuerdos.
 */
export function acuerdoVigente(acuerdos: any[], hoy: Date): AcuerdoVigente | null {
  const dia = new Date(hoy.getFullYear(), hoy.getMonth(), hoy.getDate()).getTime();
  for (const ag of acuerdos || []) {
    if (String(ag?.estado || '') !== 'activo') continue;
    const cuotas: CuotaAcuerdo[] = Array.isArray(ag.cuotas) ? ag.cuotas : [];
    const algunaPagada = cuotas.some((c) => c.estado === 'pagado');
    const abono = String(ag.abonoInicialEstado || '');
    if ((abono === 'pendiente' || abono === 'no_aplica') && !algunaPagada) continue; // por aceptar
    // Acuerdo que se firma en la app: sin la firma del propietario todavía no rige.
    if (ag.requiereFirma === true && !ag?.firmaPropietario?.fecha) continue;
    const gracia = Number(ag.diasGracia ?? 5);
    const cuotaVencida = cuotas.some((c) => {
      if (c.estado === 'pagado' || c.estado === 'en_revision' || c.estado === 'parcial') return false;
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(c.fechaVencimiento || ''));
      if (!m) return false;
      const limite = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + gracia).getTime();
      return limite < dia;
    });
    const mesesCubiertos: MesMora[] = (Array.isArray(ag.mesesCubiertos) ? ag.mesesCubiertos : [])
      .map((x: any) => {
        const i = idxMes({ mes: x?.mes, anio: Number(x?.anio) });
        return i < 0 ? null : { mes: MESES_MORA[i % 12], anio: Math.floor(i / 12) };
      })
      .filter(Boolean) as MesMora[];
    return { cuotaVencida, mesesCubiertos };
  }
  return null;
}
