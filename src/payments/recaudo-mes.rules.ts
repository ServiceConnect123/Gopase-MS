/**
 * Recaudo de administración DE un mes: lo confirmado de la cuota de ese mes,
 * según el concepto ("Administración Diciembre 2026"), no según el día en que
 * se pagó. Es el mismo criterio del resumen de Pagos.
 *
 * El Inicio sumaba todo lo recibido en el mes (meses atrasados y anticipados) y
 * lo comparaba con lo esperado del mes: decía "100%" mientras Pagos decía 33%
 * (OBS-35). Función pura para poder probarla.
 */

const MESES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio',
  'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

/** Fondo por defecto; los pagos antiguos sin tipo también son de administración. */
const FONDO_ADMIN = 'administración';

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

export interface RecaudoDelMes {
  /** Mes consultado, AAAA-MM. */
  mes: string;
  recaudado: number;
}

/** `ym`: AAAA-MM. Solo el fondo de administración y pagos Confirmados. */
export function recaudoAdministracionDelMes(pagos: any[], ym: string): RecaudoDelMes {
  const [anio, m] = String(ym).split('-').map(Number);
  const nombreMes = MESES[(m || 1) - 1];
  const recaudado = (pagos || [])
    .filter((p) => norm(p?.estado) === 'confirmado')
    .filter((p) => (norm(p?.tipoRecaudo) || FONDO_ADMIN) === FONDO_ADMIN)
    .filter((p) => {
      const c = norm(p?.concepto);
      return c.includes(nombreMes) && c.includes(String(anio));
    })
    .reduce((s, p) => s + (parseFloat(String(p?.valor)) || 0), 0);
  return { mes: ym, recaudado };
}
