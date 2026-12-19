import { destinosValidos, listaMetodos, tarifaDeUsuario } from '../cuota/cuota.rules';
import { runFinanceChat, type ChatTurn, type OwnerRow } from './finance-chat.ai';
import { claveCache, generarConIA, guardarCache, hoyColombia, leerCache, parsearJsonIA, reducirImagen } from '../ai/gemini';
import { hoyISO, pagaCuota } from '../tenants/tenant-rules';
import { armarRecordatorio, MesMora, PlantillasMora, variablesRecordatorio } from './recordatorio-mora.rules';
import { acuerdoVigente, evaluarEstadoCuenta, EstadoCuenta, mesSinPagoVencido, ResultadoEstadoCuenta } from './estado-cuenta.rules';
import { inicioPorPagos, mesesConfirmadosAdmin } from './inicio-cobro.rules';
import { construirIndice, datosDeConjunto, type IndiceConjuntos } from './indice-conjunto.rules';
import { pagosDelConjunto } from './pagos-conjunto.rules';
import { acuerdoAlDia } from '../notifications/recordatorios.rules';
import { cuotasDeUnidad, fondoAbierto, fondoDePago as fondoDelPago, LineaExtra, resumenObligatorio, resumenObligatorioConjunto, resumenVoluntario, UnidadRef, validarLineaExtra } from './cobros-extra.rules';
import { aplicaAUnidad } from '../funds/funds.rules';
import { aportesPorPropietario, esMes, metaDelMes, nombreMes, pagosDelMes } from './aportes-recaudo.rules';
import {
  CAJA_GENERAL,
  cajaDeFondo,
  deltasTraslado,
  esTraslado,
  montoDe,
  prestamosPendientes,
  reversoDePrestamo,
  TIPO_TRASLADO,
  validarTraslado,
} from './cajas.rules';
import { Injectable, Logger } from '@nestjs/common';
import { FirebaseService } from '../firebase/firebase.service';
import { PropertiesService } from '../properties/properties.service';
import { ReportsService } from '../reports/reports.service';
import { FundsService, DEFAULT_FUND_NAME } from '../funds/funds.service';
import { ReceiptData } from '../notifications/receipt-image.generator';
import { frontendUrl } from '../common/app-env';
import { pngFirma, validarTrazos } from '../avisos/firma';
import { claveDuplicado } from './duplicados.rules';
import { etiquetaMes, mesAnioDeConcepto, MovimientoHistorial, moverConcepto, pagoQueOcupa } from './mover-mes.rules';

/**
 * Lecturas y cálculos de la pantalla de Pagos, movidos del frontend al backend.
 * Lee de Firebase RTDB (mirror/pagos, mirror/usuarios). El frontend solo pinta.
 *
 * Replica la lógica de payments.tsx:
 *   - getUserOverallStatus  -> estado global (isAlDia, paidCount, totalApplicable)
 *   - getUserMonthlyStatus  -> estado mes a mes de un usuario
 *   - getDebtors            -> deudores de un mes (con teléfono)
 */
const MONTHS = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

export interface Pago {
  id: string;
  usuario: string;
  concepto: string;
  valor: any;
  fecha: string;
  estado: string;
  referencia: string;
  /** Marca de "duplicado validado por el admin" (no vuelve al reporte). */
  dupOk?: boolean;
  /** Fecha/hora de creación del registro (ISO). Vacía en pagos antiguos. */
  createdAt?: string;
  /** Conjunto del pago (pagos registrados desde Firebase; vacío en algunos antiguos). */
  conjunto?: string;
}

interface Usuario {
  usuario: string;
  nombre: string;
  rol: string;
  phone: string;
  conjunto: string;
  parcela?: string;
  fechaIngreso?: string;
}

/** Estado de hoy de un usuario: columnas de contexto + regla única de mora. */
export type EstadoHoy = { m2: string; m1: string; actual: string; sinInicioCobro: boolean } & ResultadoEstadoCuenta;

const normUsuario = (v: unknown): string => String(v ?? '').trim().toLowerCase();

export interface AdminListItem {
  username: string;
  name: string;
  paidCount: number;
  totalApplicable: number;
  isAlDia: boolean;
  /** Estado de cuenta (regla única, ver estado-cuenta.rules.ts). */
  estado: EstadoCuenta;
  /** Meses de administración vencidos sin pagar. */
  mesesMora: number;
  /** No tiene fecha de inicio de cobro: solo se miran los últimos meses. */
  sinInicioCobro: boolean;
  /** Unidad (casa/apto) del propietario. */
  unit: string;
  phone: string;
  /**
   * Estado de los 12 meses del año, un carácter por mes (Ene..Dic):
   * p = pagado, c = por confirmar, m = pendiente vencido (mora),
   * d = disponible (aún no vence), n = no aplica (antes del ingreso).
   * Misma regla que getUserMonths, para la tira de meses de la lista.
   */
  months: string;
  /** Meses con pago esperando confirmación. */
  pendingCount: number;
  /** Total confirmado en el año. */
  paidTotal: number;
  /** Comprobantes rechazados por falsos/alterados (alerta para el admin). */
  alertaComprobantes?: number;
}

export interface MonthStatus {
  month: string;
  status: string;
  color: string;
  icon: string;
  payment: Pago | null;
  /** Nº de pagos registrados en ese mes (>1 indica duplicado). */
  count: number;
  /** Todos los pagos del mes (para auditar/eliminar duplicados). */
  payments: Pago[];
}

export interface Debtor {
  name: string;
  phone: string;
  username: string;
}

/** Grupo de pagos repetidos (mismo usuario + mes + año + tipo de recaudo). */
export interface DuplicateGroup {
  usuario: string;
  nombre: string;
  mes: string;
  anio: string;
  /** Tipo de recaudo del grupo (Administración, recaudo extra...). */
  fondo: string;
  count: number;
  /** Suma de los pagos "de más" (todos menos uno). */
  montoExtra: number;
  pagos: Pago[];
}

/** Fila mensual del resumen financiero (igual que kpi.tsx). */
export interface FinanceMonth {
  month: string;      // abreviado (Ene, Feb...)
  monthFull: string;  // completo (Enero...)
  income: number;     // cuotas confirmadas del mes + ingresos extra del mes
  expenses: number;   // gastos del mes
  ajuste: number;     // ajustes de cuadre del mes (+/-)
  traslado: number;   // traslados netos con cajas propias (+ entra / − sale). No es ingreso ni gasto.
  balance: number;    // income - expenses + ajuste (sin traslados)
  recaudoPercent: number;
  saldoCaja: number;  // acumulado, arrancando desde el saldo inicial (arrastre)
}

/**
 * Dinero que ENTRÓ en caja en un mes, según la FECHA del pago/registro (no el
 * mes al que corresponde la cuota). Incluye cuotas confirmadas + ingresos extra.
 */
export interface RecaudoMes {
  month: string;      // abreviado (Ene, Feb...)
  monthFull: string;  // completo (Enero...)
  cuotas: number;     // suma de cuotas confirmadas cuya fecha cae en el mes
  extra: number;      // suma de ingresos extra cuya fecha cae en el mes
  total: number;      // cuotas + extra
  count: number;      // nº de pagos de cuota con fecha en el mes
}

export interface FinanceSummary {
  monthlyData: FinanceMonth[];
  /** Dinero realmente ingresado por mes (según fecha del pago), 12 meses del año. */
  recaudoPorMes: RecaudoMes[];
  totals: {
    totalIncome: number;
    totalExpenses: number;
    totalAjuste: number;
    totalBalance: number;
    /** Traslados netos de la caja general en el año (no es ingreso ni gasto). */
    totalTraslado: number;
    /** Saldo de la caja general al CIERRE del año consultado. */
    saldoCaja: number;
    /** Dinero que hay hoy en la caja general: todos los años, sin depender del consultado. */
    saldoTotal: number;
  };
  /** Saldo acumulado de años anteriores (arrastre). */
  saldoInicial: number;
  totalUsers: number;
  /** Desglose del año por tipo de recaudo (fondo). */
  porFondo: Array<{
    id: string;
    nombre: string;
    esDefault: boolean;
    visibleParaPropietario: boolean;
    /** true si el fondo es una caja separada (saldo propio). */
    cajaPropia: boolean;
    metaMensual: number;
    metaAnual: number;
    recaudado: number;
    gastado: number;
    /** Traslados netos del año por fondo (+ recibió / − entregó). */
    trasladado: number;
    neto: number;
  }>;
  /**
   * Cajas separadas (una por fondo con cajaPropia). Cada una con su saldo propio
   * y arrastre, EXCLUIDA del saldoCaja general. Permite cuadre independiente.
   */
  cajas: Array<{
    id: string;
    nombre: string;
    saldoInicial: number;
    ingresos: number;
    gastos: number;
    ajuste: number;
    /** Traslados netos del año (+ recibió / − entregó). */
    traslados: number;
    usoRestringido: boolean;
    /** Saldo al cierre del año consultado. */
    saldoCaja: number;
    /** Dinero que hay hoy en la caja (todos los años). */
    saldoTotal: number;
  }>;
  /** Traslados entre cajas del año (más recientes primero). */
  traslados: Array<{
    id: string;
    fecha: string;
    desde: string;
    hacia: string;
    monto: number;
    motivo: string;
    prestamo: boolean;
    devuelto: boolean;
    fechaDevolucion: string;
    devuelveA: string;
    soporte: string;
  }>;
  /** Préstamos entre cajas sin devolver (de cualquier año). */
  prestamosPendientes: Array<{ id: string; fecha: string; desde: string; hacia: string; monto: number; fechaDevolucion: string; motivo: string }>;
  /** Ingresos de los últimos 6 meses (por fecha del pago), apilados por concepto (fondo). */
  ingresosPorConcepto: Array<{ mes: string; label: string; total: number; porFondo: Record<string, number> }>;
  /** Movimientos recientes del año: ingresos, gastos y traslados (más recientes primero). */
  movimientos: Array<{ tipo: 'Ingreso' | 'Gasto' | 'Traslado'; descripcion: string; caja: string; fecha: string; monto: number }>;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly firebase: FirebaseService,
    private readonly properties: PropertiesService,
    private readonly reports: ReportsService,
    private readonly funds: FundsService,
  ) {}

  private parseFechaIngreso(raw: any): { year: number; monthIndex: number } | null {
    const s = String(raw || '').trim();
    if (!s) return null;
    const datePart = s.split('T')[0].split(' ')[0];
    let m = datePart.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
    if (m) return { year: parseInt(m[1], 10), monthIndex: parseInt(m[2], 10) - 1 };
    m = datePart.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
    if (m) return { year: parseInt(m[3], 10), monthIndex: parseInt(m[2], 10) - 1 };
    const d = new Date(s);
    if (!isNaN(d.getTime())) return { year: d.getFullYear(), monthIndex: d.getMonth() };
    return null;
  }

  /**
   * Desde qué mes se le cobra administración al usuario:
   *  1. Su fecha de ingreso, si la tiene (manda siempre).
   *  2. Si no, el mes en que empezó a pagar, cuando lleva al menos 2 meses
   *     seguidos confirmados y antes no tiene pagos (ver inicio-cobro.rules.ts).
   *  3. Si no, null: se mantiene la regla anterior.
   * `pagosAll` deben ser los pagos de TODOS los años (no filtrados por año).
   */
  private inicioCobro(u: Usuario | undefined | null, pagosAll?: Pago[]): { year: number; monthIndex: number } | null {
    const ingreso = this.parseFechaIngreso(u?.fechaIngreso);
    if (ingreso || !u || !pagosAll) return ingreso;
    const idx = inicioPorPagos(mesesConfirmadosAdmin(this.pagosDeUsuario(pagosAll, u.usuario) as any[]));
    return idx === null ? null : { year: Math.floor(idx / 12), monthIndex: idx % 12 };
  }

  /**
   * Lee una colección "mirror/x" y la devuelve como array de valores.
   *
   * Se sirve desde la caché en vivo de FirebaseService (listener RTDB): no
   * descarga el árbol en cada petición. Los elementos son COMPARTIDOS entre
   * peticiones: no mutarlos (copiar con spread si hace falta).
   */
  async readCollection<T>(name: string): Promise<T[]> {
    if (!this.firebase.isEnabled()) throw new Error('Servicio no disponible.');
    return this.firebase.liveValues<T>(`mirror/${name}`);
  }

  // ------------------------------------------------------------------
  // Índice por conjunto y por usuario (memoizado por versión de los datos)
  // ------------------------------------------------------------------
  private indiceMemo: { clave: string; promesa: Promise<IndiceConjuntos<Pago, Usuario>> } | null = null;

  /**
   * Índice de pagos y usuarios por conjunto y por usuario. Se arma UNA vez por
   * versión de mirror/pagos + mirror/usuarios (Firebase avisa cada cambio), así
   * que nunca sirve datos viejos y las consultas no recorren todos los conjuntos.
   */
  private async indice(): Promise<IndiceConjuntos<Pago, Usuario>> {
    const [vp, vu] = await Promise.all([
      this.firebase.liveVersion('mirror/pagos'),
      this.firebase.liveVersion('mirror/usuarios'),
    ]);
    const memoizable = vp >= 0 && vu >= 0;
    const clave = `${vp}:${vu}`;
    if (memoizable && this.indiceMemo?.clave === clave) return this.indiceMemo.promesa;
    const promesa = Promise.all([
      this.readCollection<Pago>('pagos'),
      this.readCollection<Usuario>('usuarios'),
    ]).then(([pagos, usuarios]) => construirIndice(pagos, usuarios));
    if (memoizable) {
      const memo = { clave, promesa };
      this.indiceMemo = memo;
      promesa.catch(() => { if (this.indiceMemo === memo) this.indiceMemo = null; });
    }
    return promesa;
  }

  /**
   * Pagos y usuarios del alcance pedido: solo los del conjunto. Sin conjunto
   * (tareas internas o modo legado sin sesión) devuelve todo, como antes.
   */
  async datosDelAlcance(conjunto: string, isSuperAdmin = false): Promise<{ pagos: Pago[]; usuarios: Usuario[] }> {
    if (isSuperAdmin || !conjunto) {
      const [pagos, usuarios] = await Promise.all([
        this.readCollection<Pago>('pagos'),
        this.readCollection<Usuario>('usuarios'),
      ]);
      return { pagos, usuarios };
    }
    return datosDeConjunto(await this.indice(), conjunto);
  }

  /** Pagos de un usuario (clave exacta, como pagosDeUsuario), sin recorrer todos. */
  async pagosDe(username: string): Promise<Pago[]> {
    return ((await this.indice()).porUsuario.get(username) || []).slice();
  }

  /** Primer usuario con ese `usuario` exacto (equivale a usuarios.find). */
  async usuarioDe(username: string): Promise<Usuario | undefined> {
    return (await this.indice()).usuarioPorNombre.get(username);
  }

  /** Pagos del año (filtra por que el concepto incluya el año). */
  private filterPagosByYear(pagos: Pago[], year: number): Pago[] {
    const y = String(year);
    return pagos.filter((p) => (p.concepto || '').includes(y));
  }

  /**
   * ¿El pago es del año? Si el concepto trae el año (cuotas de administración)
   * manda el concepto; si no lo trae (abono o cuota de un acuerdo, beneficio,
   * reserva) se usa el año de su fecha. Antes esos pagos no aparecían en Pagos
   * (no se podían aprobar) ni sumaban al recaudo del año.
   *
   * Solo para LISTAS y TOTALES de dinero. El estado de cada mes sigue usando
   * filterPagosByYear (concepto con mes y año), así no cambia en datos viejos.
   */
  private esDelAnio(p: Pago, year: number): boolean {
    const c = String(p.concepto || '');
    if (/\b20\d{2}\b/.test(c)) return c.includes(String(year));
    const f = String(p.fecha || (p as any).createdAt || '');
    const m = f.match(/\b(20\d{2})\b/);
    return m ? Number(m[1]) === year : false;
  }

  private pagosDelAnio(pagos: Pago[], year: number): Pago[] {
    return pagos.filter((p) => this.esDelAnio(p, year));
  }

  /** Índice usuario -> pagos, memoizado por array (vive lo que vive la petición). */
  private readonly byUserIndex = new WeakMap<Pago[], Map<string, Pago[]>>();

  /**
   * Pagos de un usuario dentro de `pagos`, vía un índice construido una sola vez
   * por array. Evita recorrer TODOS los pagos por cada usuario y mes (costo
   * usuarios x meses x pagos, que bloqueaba el event loop con conjuntos grandes).
   */
  pagosDeUsuario(pagos: Pago[], username: string): Pago[] {
    let index = this.byUserIndex.get(pagos);
    if (!index) {
      index = new Map<string, Pago[]>();
      for (const p of pagos) {
        const arr = index.get(p.usuario);
        if (arr) arr.push(p);
        else index.set(p.usuario, [p]);
      }
      this.byUserIndex.set(pagos, index);
    }
    return index.get(username) || [];
  }

  /** ¿El usuario tiene pago Confirmado en ese mes+año? */
  private isPaidMonth(pagos: Pago[], username: string, idx: number, year: number): boolean {
    const month = MONTHS[idx];
    return this.pagosDeUsuario(pagos, username).some((p) => {
      const conceptLower = (p.concepto || '').toLowerCase();
      return (
        conceptLower.includes(month.toLowerCase()) &&
        (p.concepto || '').includes(String(year)) &&
        (p.estado || '').toLowerCase() === 'confirmado'
      );
    });
  }

  /**
   * Conteo de meses pagados / exigibles de un usuario en un año. Su `isAlDia`
   * es solo por año y NO es la regla oficial: el estado "al día" sale de
   * estadoAlDiaHoy (la misma regla de Home y del reporte).
   */
  private overallStatus(pagos: Pago[], u: Usuario, year: number, pagosAll?: Pago[]) {
    const todayMonthIndex = new Date().getMonth();
    const isCurrentYear = year === new Date().getFullYear();
    const maxMonth = isCurrentYear ? todayMonthIndex : 11;

    const ingreso = this.inicioCobro(u, pagosAll);
    const ingresoYear = ingreso?.year ?? 0;
    const ingresoMonthIndex = ingreso?.monthIndex ?? 0;

    let startMonth = 0;
    if (ingreso && ingresoYear === year) startMonth = ingresoMonthIndex;
    else if (ingreso && ingresoYear > year) return { paidCount: 0, totalApplicable: 0, isAlDia: true };

    let paidCount = 0;
    let totalApplicable = 0;
    for (let idx = startMonth; idx <= maxMonth; idx++) {
      totalApplicable++;
      if (this.isPaidMonth(pagos, u.usuario, idx, year)) paidCount++;
    }

    const lastDueMonth = isCurrentYear ? todayMonthIndex - 1 : 11;
    let ultimoMesPagado = -1;
    for (let idx = 11; idx >= 0; idx--) {
      if (this.isPaidMonth(pagos, u.usuario, idx, year)) { ultimoMesPagado = idx; break; }
    }

    const isAlDia = lastDueMonth < startMonth ? true : ultimoMesPagado >= lastDueMonth;
    return { paidCount, totalApplicable, isAlDia };
  }

  /**
   * Estado compacto de los 12 meses de un usuario (ver AdminListItem.months).
   * Misma regla que getUserMonths, pero en una sola pasada por los pagos del
   * usuario (la lista admin lo calcula para todos los propietarios).
   */
  /**
   * graciaActiva: si el mes en curso sigue en gracia sale 'd' (disponible);
   * terminada la gracia sale 'm' (en mora), igual que en el estado de cuenta.
   */
  private monthCodes(pagos: Pago[], u: Usuario, year: number, pagosAll?: Pago[], graciaActiva = true): { months: string; pendingCount: number; paidTotal: number } {
    const now = new Date();
    const isCurrentYear = year === now.getFullYear();
    const todayMonthIndex = now.getMonth();
    const ingreso = this.inicioCobro(u, pagosAll);
    const ingresoYear = ingreso?.year ?? 0;
    const ingresoMonthIndex = ingreso?.monthIndex ?? -1;

    const delUsuario = this.pagosDeUsuario(pagos, u.usuario);
    const conceptos = delUsuario.map((p) => (p.concepto || '').toLowerCase());
    let pendingCount = 0;
    let paidTotal = 0;
    let months = '';
    for (let idx = 0; idx < 12; idx++) {
      const name = MONTHS[idx].toLowerCase();
      if (ingresoYear > 0 && (year < ingresoYear || (year === ingresoYear && idx < ingresoMonthIndex))) {
        // Antes del inicio de cobro no se exige, pero un pago por confirmar de
        // ese mes se muestra para que la administración lo vea y lo resuelva.
        const pendienteAqui = delUsuario.some(
          (p, i) => conceptos[i].includes(name) && (p.estado === 'Pendiente' || p.estado === 'Parcial'),
        );
        if (pendienteAqui) { months += 'c'; pendingCount++; } else months += 'n';
        continue;
      }
      let confirmed = false;
      let pending = false;
      let any = false;
      for (let i = 0; i < delUsuario.length; i++) {
        if (!conceptos[i].includes(name)) continue;
        any = true;
        const estado = delUsuario[i].estado;
        if (estado === 'Confirmado') {
          confirmed = true;
          paidTotal += parseFloat(String(delUsuario[i].valor)) || 0;
        } else if (estado === 'Pendiente') {
          pending = true;
        } else if (estado === 'Parcial') {
          // Pagó una parte: el dinero cuenta, el mes aún no (falta el resto).
          pending = true;
          paidTotal += parseFloat(String(delUsuario[i].valor)) || 0;
        }
      }
      if (confirmed) months += 'p';
      else if (pending) { months += 'c'; pendingCount++; }
      else if (!any && !mesSinPagoVencido(year * 12 + idx, now.getFullYear() * 12 + todayMonthIndex, graciaActiva)) months += 'd';
      else months += 'm';
    }
    return { months, pendingCount, paidTotal };
  }

  // -------------------- API pública --------------------

  /** Lista de propietarios del conjunto con su estado de pago (vista admin). */
  async getAdminList(conjunto: string, year: number, isSuperAdmin = false): Promise<AdminListItem[]> {
    const { pagos: pagosAll, usuarios } = await this.datosDelAlcance(conjunto, isSuperAdmin);
    const pagos = this.filterPagosByYear(pagosAll, year);

    let users = usuarios.filter((u) => pagaCuota(u));
    if (!isSuperAdmin && conjunto) {
      users = users.filter((u) => (u.conjunto || '') === conjunto);
    }

    const alertas = await this.alertasComprobantes();
    // Estado de cuenta HOY con la regla única (estado-cuenta.rules.ts). No depende
    // del año elegido en la pantalla: el año solo cambia la grilla de meses.
    const alDiaHoy = await this.estadoAlDiaHoy(pagosAll, users, isSuperAdmin ? '' : conjunto);
    // Pagos por confirmar de cada usuario, de cualquier año y concepto: la misma
    // cuenta que el Inicio. Antes salían de la tira de meses y se perdían los de
    // meses antes del inicio de cobro y los pagos de beneficio (sin mes).
    const porConfirmar = new Map<string, number>();
    for (const p of pagosAll) {
      const e = String(p.estado || '').trim().toLowerCase();
      if (e !== 'pendiente' && e !== 'procesando') continue;
      const k = normUsuario(p.usuario);
      porConfirmar.set(k, (porConfirmar.get(k) || 0) + 1);
    }
    // Gracia del mes en curso por conjunto (la tira usa la misma regla que la mora).
    const graciaPorConjunto = new Map<string, boolean>();
    for (const c of Array.from(new Set(users.map((u) => String(u.conjunto || '').trim())))) {
      graciaPorConjunto.set(c.toLowerCase(), await this.graciaActivaDe(c));
    }
    const list: AdminListItem[] = users.map((u) => {
      const { paidCount, totalApplicable } = this.overallStatus(pagos, u, year, pagosAll);
      const est = alDiaHoy.get(u.usuario);
      const isAlDia = est?.alDia ?? false;
      const { months, paidTotal } = this.monthCodes(pagos, u, year, pagosAll, graciaPorConjunto.get(String(u.conjunto || '').trim().toLowerCase()) ?? true);
      const pendingCount = porConfirmar.get(normUsuario(u.usuario)) || 0;
      return {
        estado: est?.estado ?? 'en_mora',
        mesesMora: est?.mesesMora.length ?? 0,
        sinInicioCobro: est?.sinInicioCobro ?? false,
        alertaComprobantes: alertas.get(String(u.usuario).toLowerCase()) || 0,
        username: u.usuario,
        name: u.nombre || u.usuario,
        paidCount,
        totalApplicable,
        isAlDia,
        unit: u.parcela || '',
        phone: u.phone || '',
        months,
        pendingCount,
        paidTotal,
      };
    });

    list.sort((a, b) => (a.isAlDia === b.isAlDia ? a.name.localeCompare(b.name) : a.isAlDia ? 1 : -1));
    return list;
  }

  /** Estado mes a mes de un usuario (para el detalle). */
  async getUserMonths(username: string, year: number): Promise<MonthStatus[]> {
    // Solo los pagos de este usuario (índice), no los de todos los conjuntos.
    const [pagosAll, u] = await Promise.all([this.pagosDe(username), this.usuarioDe(username)]);
    const pagos = this.filterPagosByYear(pagosAll, year);
    const ingreso = this.inicioCobro(u, pagosAll);
    const ingresoYear = ingreso?.year ?? 0;
    const ingresoMonthIndex = ingreso?.monthIndex ?? -1;
    const hoy = new Date();
    const actualIdx = hoy.getFullYear() * 12 + hoy.getMonth();
    const graciaActiva = await this.graciaActivaDe(String(u?.conjunto || ''), hoy);

    return MONTHS.map((month, idx) => {
      const userPayments = this.pagosDeUsuario(pagos, username).filter((p) =>
        (p.concepto || '').toLowerCase().includes(month.toLowerCase()),
      );

      let status = 'Pendiente';
      let color = '#F44336';
      let icon = 'close-circle';
      const payment = userPayments.find((p) => p.estado === 'Confirmado') || userPayments[0] || null;

      if (ingresoYear > 0 && (year < ingresoYear || (year === ingresoYear && idx < ingresoMonthIndex))) {
        return { month, status: 'No aplica', color: '#757575', icon: 'remove-circle-outline', payment: null, count: 0, payments: [] };
      }

      if (userPayments.length > 0) {
        const hasConfirmed = userPayments.some((p) => p.estado === 'Confirmado');
        const hasPending = userPayments.some((p) => p.estado === 'Pendiente' || p.estado === 'Parcial');
        if (hasConfirmed) { status = 'Pagado'; color = '#4CAF50'; icon = 'checkmark-circle'; }
        else if (hasPending) { status = 'Por confirmar'; color = '#FF9800'; icon = 'time'; }
      } else if (!mesSinPagoVencido(year * 12 + idx, actualIdx, graciaActiva)) {
        // Futuro, o el mes en curso mientras dura la gracia (regla única).
        status = 'Disponible'; color = '#2196F3'; icon = 'add-circle-outline';
      }

      // Se exponen el pago y sus alias con tipoRecaudo normalizado (para que la
      // UI pueda mostrar el fondo de cada mes).
      return {
        month,
        status,
        color,
        icon,
        payment: payment ? this.withPositionalAliases(payment) : null,
        count: userPayments.length,
        payments: userPayments.map((p) => this.withPositionalAliases(p)),
      };
    });
  }

  /**
   * Desglose de lo pagado (confirmado) por un propietario en el año, agrupado por
   * TIPO DE RECAUDO (fondo). Para mini-gráficas del usuario. Normaliza el fondo
   * (pagos antiguos sin tipo => 'Administración').
   */
  async getOwnerFundBreakdown(username: string, year: number): Promise<{
    username: string;
    year: number;
    fondos: { fondo: string; total: number; count: number }[];
    total: number;
  }> {
    const pagosAll = await this.pagosDe(username);
    const pagos = this.pagosDelAnio(pagosAll, year).filter(
      (p) => p.usuario === username && ['confirmado', 'parcial'].includes(String(p.estado || '').toLowerCase()),
    );
    const porFondo = new Map<string, { total: number; count: number }>();
    let total = 0;
    for (const p of pagos) {
      const fondo = String((p as any).tipoRecaudo || 'Administración').trim() || 'Administración';
      const valor = parseFloat(String(p.valor)) || 0;
      const prev = porFondo.get(fondo) || { total: 0, count: 0 };
      porFondo.set(fondo, { total: prev.total + valor, count: prev.count + 1 });
      total += valor;
    }
    const fondos = Array.from(porFondo.entries())
      .map(([fondo, v]) => ({ fondo, total: v.total, count: v.count }))
      .sort((a, b) => b.total - a.total);
    return { username, year, fondos, total };
  }

  /**
   * Estadística de pago de un propietario en un año: estado mes a mes (pagado o
   * no, monto, estado), total pagado y cuántos meses aplicables ya pagó. Reutiliza
   * getUserMonths (misma lógica que la pantalla de Pagos).
   */
  async getOwnerStats(username: string, year: number): Promise<{
    username: string;
    nombre: string;
    year: number;
    meses: { month: string; pagado: boolean; monto: number; estado: string }[];
    totalPagado: number;
    mesesPagados: number;
    totalAplicable: number;
  }> {
    const [months, usuarios] = await Promise.all([
      this.getUserMonths(username, year),
      this.readCollection<Usuario>('usuarios'),
    ]);
    const u = usuarios.find((x) => x.usuario === username);

    let totalPagado = 0;
    let mesesPagados = 0;
    let totalAplicable = 0;
    const meses = months.map((m) => {
      const pagado = m.status === 'Pagado';
      // "No aplica" (antes del ingreso del propietario) no cuenta como aplicable.
      if (m.status !== 'No aplica') totalAplicable++;
      const monto = pagado && m.payment ? parseFloat(String(m.payment.valor)) || 0 : 0;
      if (pagado) { mesesPagados++; totalPagado += monto; }
      return { month: m.month, pagado, monto, estado: m.status };
    });

    return {
      username,
      nombre: u?.nombre || username,
      year,
      meses,
      totalPagado,
      mesesPagados,
      totalAplicable,
    };
  }

  /** M-2, M-1 y mes actual (del más antiguo al actual), con su año propio. */
  private mesesRelevantes(now: Date): { idx: number; anio: number; label: string }[] {
    const relMonth = (offset: number) => {
      const d = new Date(now.getFullYear(), now.getMonth() - offset, 1);
      return { idx: d.getMonth(), anio: d.getFullYear(), label: `${MONTHS[d.getMonth()]} ${d.getFullYear()}` };
    };
    return [relMonth(2), relMonth(1), relMonth(0)];
  }

  /** ¿Sigue vigente la gracia del mes actual? (hoy <= 1° del mes + N días corridos). */
  /** ¿Sigue la gracia del mes en curso en este conjunto? (10 días si no está configurada). */
  private async graciaActivaDe(conjunto: string, hoy: Date = new Date()): Promise<boolean> {
    let dias = 10;
    try {
      if (conjunto.trim()) dias = await this.properties.getDiasGraciaPropietario(conjunto, 10);
    } catch {
      dias = 10;
    }
    return this.graciaVigente(hoy, dias);
  }

  private graciaVigente(now: Date, diasGracia: number): boolean {
    const hoyMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const finGracia = new Date(now.getFullYear(), now.getMonth(), 1 + diasGracia);
    return hoyMs <= finGracia.getTime();
  }

  /**
   * Estado "al día" HOY de cada usuario: la regla ÚNICA que usan el reporte al
   * día, Home (vigilante/admin) y la lista de Pagos. Ver getAlDiaReport.
   * Los días de gracia son los del conjunto de cada usuario (cacheados), así la
   * vista global del superAdmin también respeta la configuración de cada conjunto.
   */
  private async estadoAlDiaHoy(
    pagosAll: Pago[],
    users: Usuario[],
    conjunto: string,
  ): Promise<Map<string, EstadoHoy>> {
    const now = new Date();
    const [mesM2, mesM1, mesM] = this.mesesRelevantes(now);

    // Gracia por conjunto (una lectura por conjunto distinto).
    const graciaPorConjunto = new Map<string, boolean>();
    const graciaDe = async (c: string): Promise<boolean> => {
      const key = c.trim().toLowerCase();
      if (!graciaPorConjunto.has(key)) {
        let dias = 10;
        try {
          if (c.trim()) dias = await this.properties.getDiasGraciaPropietario(c, 10);
        } catch {
          // Sin configuración legible: gracia por defecto (10 días).
        }
        graciaPorConjunto.set(key, this.graciaVigente(now, dias));
      }
      return graciaPorConjunto.get(key)!;
    };

    // Pagos cacheados por año (isPaidMonth filtra sobre pagos ya de ese año).
    const pagosPorAnio = new Map<number, Pago[]>();
    const getPagosAnio = (anio: number) => {
      if (!pagosPorAnio.has(anio)) pagosPorAnio.set(anio, this.filterPagosByYear(pagosAll, anio));
      return pagosPorAnio.get(anio)!;
    };

    // Estado de un mes para un usuario: 'Pagado' | 'Pendiente' | 'N/A'.
    const estadoMes = (u: Usuario, mes: { idx: number; anio: number }): string => {
      const ingreso = this.inicioCobro(u, pagosAll);
      if (ingreso) {
        const antesDeIngreso =
          mes.anio < ingreso.year || (mes.anio === ingreso.year && mes.idx < ingreso.monthIndex);
        if (antesDeIngreso) return 'N/A';
      }
      return this.isPaidMonth(getPagosAnio(mes.anio), u.usuario, mes.idx, mes.anio)
        ? 'Pagado'
        : 'Pendiente';
    };

    const acuerdos = await this.acuerdosPorUsuario();
    const out = new Map<string, EstadoHoy>();
    for (const u of users) {
      const m2 = estadoMes(u, mesM2);
      const m1 = estadoMes(u, mesM1);
      const actual = estadoMes(u, mesM);
      const graciaActiva = await graciaDe(conjunto || u.conjunto || '');
      // Regla única de mora (estado-cuenta.rules.ts): todos los meses vencidos
      // desde el inicio de cobro, gracia para el mes en curso, pagos por
      // confirmar en revisión y acuerdos vigentes aparte. M-2/M-1/actual se
      // conservan solo como columnas de contexto del reporte.
      const cuenta = this.estadoCuentaDe(u, pagosAll, now, graciaActiva, acuerdos.get(normUsuario(u.usuario)) || []);
      out.set(u.usuario, { m2, m1, actual, ...cuenta });
    }
    return out;
  }

  /**
   * Datos de cuenta para el paz y salvo de una unidad: estado con la regla única,
   * códigos mes a mes (para «pagado hasta»), pagos por confirmar, acuerdos y
   * cuotas de cobros extra obligatorios. null si el usuario no existe.
   */
  async datosPazYSalvo(usuario: string, hoy: Date = new Date()) {
    const [pagosAll, usuarios] = await Promise.all([
      this.readCollection<Pago>('pagos'),
      this.readCollection<Usuario>('usuarios'),
    ]);
    const u: any = usuarios.find((x) => normUsuario(x.usuario) === normUsuario(usuario));
    if (!u) return null;
    let dias = 10;
    try {
      if (u.conjunto) dias = await this.properties.getDiasGraciaPropietario(u.conjunto, 10);
    } catch {
      dias = 10;
    }
    const acuerdos = (await this.acuerdosPorUsuario()).get(normUsuario(u.usuario)) || [];
    const cuenta = this.estadoCuentaDe(u, pagosAll, hoy, this.graciaVigente(hoy, dias), acuerdos);
    const anio = hoy.getFullYear();
    const codigosPorAnio: Record<number, string> = {};
    for (const a of [anio - 2, anio - 1, anio, anio + 1, anio + 2]) {
      codigosPorAnio[a] = this.monthCodes(this.filterPagosByYear(pagosAll, a), u, a, pagosAll).months;
    }
    const pagosPorConfirmar = this.pagosDeUsuario(pagosAll, u.usuario)
      .filter((p) => ['pendiente', 'procesando'].includes(String(p.estado || '').trim().toLowerCase())).length;
    let cuotasExtra: Array<{ fondo: string; estado: string }> = [];
    try {
      const extra: any = await this.getCobrosExtra(u.usuario, { incluirOcultos: true });
      cuotasExtra = (extra?.obligatorios || []).flatMap((o: any) =>
        (o.cuotas || []).map((c: any) => ({ fondo: String(o.fondo || ''), estado: String(c.estado || '') })));
    } catch {
      cuotasExtra = [];
    }
    return { usuario: u, cuenta, codigosPorAnio, actualIdx: anio * 12 + hoy.getMonth(), pagosPorConfirmar, acuerdos, cuotasExtra };
  }

  /** Acuerdos guardados, agrupados por usuario (normalizado). */
  private async acuerdosPorUsuario(): Promise<Map<string, any[]>> {
    const mapa = new Map<string, any[]>();
    let lista: any[] = [];
    try {
      lista = await this.firebase.liveValues<any>('mirror/acuerdos');
    } catch {
      lista = [];
    }
    for (const a of lista || []) {
      const k = normUsuario(a?.usuario);
      if (!k) continue;
      if (!mapa.has(k)) mapa.set(k, []);
      mapa.get(k)!.push(a);
    }
    return mapa;
  }

  /**
   * Estado de cuenta de un usuario con la regla única. Los códigos mes a mes
   * salen de monthCodes (los mismos de la tira de meses de Pagos) desde su
   * inicio de cobro; sin inicio conocido se miran M-2, M-1 y el actual.
   */
  private estadoCuentaDe(
    u: Usuario,
    pagosAll: Pago[],
    now: Date,
    graciaActiva: boolean,
    acuerdosUsuario: any[],
  ): ResultadoEstadoCuenta & { sinInicioCobro: boolean } {
    const actualIdx = now.getFullYear() * 12 + now.getMonth();
    const ingreso = this.inicioCobro(u, pagosAll);
    // Tope de 10 años hacia atrás para no recorrer historiales enormes.
    const desdeIdx = ingreso
      ? Math.max(ingreso.year * 12 + ingreso.monthIndex, actualIdx - 120)
      : actualIdx - 2;
    const codigosPorAnio: Record<number, string> = {};
    for (let anio = Math.floor(desdeIdx / 12); anio <= now.getFullYear(); anio++) {
      codigosPorAnio[anio] = this.monthCodes(this.filterPagosByYear(pagosAll, anio), u, anio, pagosAll).months;
    }
    const r = evaluarEstadoCuenta({
      codigosPorAnio,
      desdeIdx,
      hoy: now,
      graciaActiva,
      acuerdo: acuerdoVigente(acuerdosUsuario, now),
    });
    return { ...r, sinInicioCobro: !ingreso };
  }

  /**
   * Reporte "al día" de TODOS los propietarios. Muestra 3 columnas de contexto
   * (M-2, M-1, mes actual) y calcula "al día / en mora" así:
   *
   *   - Se exige tener pagados los DOS meses anteriores al actual: M-1 y M-2.
   *     Si falta alguno (y es exigible según su ingreso) => EN MORA inmediata.
   *   - El mes ACTUAL no se exige todavía: hay una GRACIA de N días CORRIDOS
   *     contados desde el 1° del MES ACTUAL (N = diasGraciaPropietario, default
   *     10, tope 180). Mientras hoy <= (1° del mes actual + N días) y tenga M-1
   *     y M-2 cubiertos, está al día aunque no haya pagado el mes actual.
   *   - Pasada esa gracia, si tampoco pagó el mes actual => en mora.
   *   - Meses anteriores al ingreso del propietario = "N/A" (no exigibles).
   *
   * Así N puede ser 10, 45, 60, ... hasta 180 días desde el 1° del mes actual.
   */
  async getAlDiaReport(conjunto: string, isSuperAdmin = false): Promise<{
    conjunto: string;
    generadoEl: string;
    diaDelMes: number;
    graciaActiva: boolean;
    diasGracia: number;
    meses: { idx: number; anio: number; label: string }[];
    propietarios: {
      nombre: string;
      parcela: string;
      usuario: string;
      m2: string;
      m1: string;
      actual: string;
      alDia: boolean;
      /** Estado con la regla única (al_dia, en_revision, con_acuerdo, acuerdo_vencido, en_mora). */
      estado: EstadoCuenta;
    }[];
    totalAlDia: number;
    totalMora: number;
  }> {
    const { pagos: pagosAll, usuarios } = await this.datosDelAlcance(conjunto, isSuperAdmin);

    const now = new Date();
    const diaDelMes = now.getDate();

    let users = usuarios.filter((u) => pagaCuota(u));
    if (!isSuperAdmin && conjunto) {
      users = users.filter((u) => (u.conjunto || '') === conjunto);
    }

    const estados = await this.estadoAlDiaHoy(pagosAll, users, isSuperAdmin ? '' : conjunto);
    // Datos de cabecera del reporte: gracia del conjunto pedido (default en vista global).
    const diasGracia = conjunto ? await this.properties.getDiasGraciaPropietario(conjunto, 10) : 10;
    const graciaActiva = this.graciaVigente(now, diasGracia);
    const meses = this.mesesRelevantes(now);

    const propietarios = users.map((u) => {
      const e = estados.get(u.usuario)!;
      return {
        nombre: u.nombre || u.usuario,
        parcela: u.parcela || '',
        usuario: u.usuario,
        m2: e.m2,
        m1: e.m1,
        actual: e.actual,
        alDia: e.alDia,
        estado: e.estado,
      };
    });

    // Orden: primero en mora, luego al día; dentro, por nombre.
    propietarios.sort((a, b) =>
      a.alDia === b.alDia ? a.nombre.localeCompare(b.nombre) : a.alDia ? 1 : -1,
    );

    return {
      conjunto: conjunto || (isSuperAdmin ? 'Todos los conjuntos' : ''),
      generadoEl: hoyISO(now),
      diaDelMes,
      graciaActiva,
      diasGracia,
      meses,
      propietarios,
      totalAlDia: propietarios.filter((p) => p.alDia).length,
      totalMora: propietarios.filter((p) => !p.alDia).length,
    };
  }

  /** Pagos de un propietario en el año (su propia vista). */
  async getOwnerPayments(username: string, year: number): Promise<Pago[]> {
    const pagosAll = await this.pagosDe(username);
    return this.pagosDelAnio(pagosAll, year).filter((p) => p.usuario === username);
  }

  /**
   * Pagos crudos del conjunto en el año (vista admin, lista de pagos). Filtra a
   * los pagos de usuarios del conjunto (salvo superAdmin, que ve todos). Se lee
   * de mirror/pagos, por lo que refleja de inmediato las escrituras del backend.
   */
  async getPaymentsList(conjunto: string, year: number, isSuperAdmin = false): Promise<Pago[]> {
    const { pagos: pagosAll, usuarios } = await this.datosDelAlcance(conjunto, isSuperAdmin);
    // year <= 0 => TODOS los años (usado por el cuadre de caja global). En otro
    // caso, filtra por el año indicado (vía el texto del concepto).
    const pagos = year > 0 ? this.pagosDelAnio(pagosAll, year) : pagosAll;
    let filtered = pagos;
    if (!isSuperAdmin && conjunto) {
      const esDelConjunto = pagosDelConjunto(usuarios, conjunto);
      filtered = pagos.filter(esDelConjunto);
    }
    return filtered.map((p) => this.withPositionalAliases(p));
  }

  /** Agrega alias posicionales dato_n a un pago para pantallas que leen por posición. */
  private withPositionalAliases(p: Pago): any {
    return {
      ...p,
      // Fondo del pago (compat: pagos antiguos sin tipo => Administración).
      tipoRecaudo: (p as any).tipoRecaudo || 'Administración',
      dato_1: p.id ?? '',
      dato_2: p.usuario ?? '',
      dato_3: p.concepto ?? '',
      dato_4: p.valor ?? '',
      dato_5: p.fecha ?? '',
      dato_6: p.estado ?? '',
      dato_7: p.referencia ?? '',
      dato_8: (p as any).tipoRecaudo || 'Administración',
    };
  }

  /**
   * Deudores con meses VENCIDOS en mora, cada uno con sus meses, su total y el
   * mensaje de recordatorio ya armado (ver recordatorio-mora.rules). Se cuenta
   * desde el último mes pagado (o por confirmar) hacia adelante, con la misma
   * regla de meses que la lista de Pagos (no cuentan los anteriores al
   * ingreso); el mes en curso no cuenta y el anterior tampoco durante los días
   * de gracia del conjunto. Del año anterior solo cuentan los
   * meses de quien ya tenía pagos registrados ese año (si no, todo el año
   * saldría en mora para quien empezó a usar GoPase después).
   */
  async getDeudoresMora(
    conjunto: string,
    opts: { plantillas?: Partial<PlantillasMora>; hoy?: Date; onlyWithPhone?: boolean } = {},
  ): Promise<Array<{ username: string; name: string; phone: string; unit: string; sinWhatsapp: boolean; estado: EstadoCuenta; meses: MesMora[]; cantidad: number; cuota: number; total: number; mensaje: string; tipo: keyof PlantillasMora; variables: Record<string, string> }>> {
    const hoy = opts.hoy || new Date();
    const [{ pagos: pagosAll, usuarios }, conjuntos] = await Promise.all([
      this.datosDelAlcance(conjunto),
      this.firebase.liveValues<any>('mirror/conjuntos').catch(() => [] as any[]),
    ]);
    const n = (x: unknown) => String(x ?? '').trim().toLowerCase();
    const conj = conjuntos.find((c: any) => n(c?.nombre) === n(conjunto) || n(c?.id) === n(conjunto)) || null;
    const users = usuarios.filter((u) => pagaCuota(u) && (u.conjunto || '') === conjunto);
    // Misma regla que Pagos e Inicio (estado-cuenta.rules.ts), con la gracia del conjunto.
    let diasGracia = 10;
    try {
      if (conjunto) diasGracia = await this.properties.getDiasGraciaPropietario(conjunto, 10);
    } catch {
      diasGracia = 10;
    }
    const graciaActiva = this.graciaVigente(hoy, diasGracia);
    const acuerdos = await this.acuerdosPorUsuario();

    const out: Array<{ username: string; name: string; phone: string; unit: string; sinWhatsapp: boolean; estado: EstadoCuenta; meses: MesMora[]; cantidad: number; cuota: number; total: number; mensaje: string; tipo: keyof PlantillasMora; variables: Record<string, string> }> = [];
    for (const u of users) {
      const phone = String(u.phone ?? '');
      const sinWhatsapp = phone.replace(/\D/g, '').length < 10;
      if (opts.onlyWithPhone !== false && sinWhatsapp) continue;
      const cuenta = this.estadoCuentaDe(u, pagosAll, hoy, graciaActiva, acuerdos.get(normUsuario(u.usuario)) || []);
      const meses = cuenta.mesesMora;
      if (!meses.length) continue;
      const cuota = conj ? Number(tarifaDeUsuario(conj, u).valor) || 0 : 0;
      out.push({
        username: u.usuario,
        name: u.nombre || u.usuario,
        phone,
        unit: u.parcela || '',
        sinWhatsapp,
        estado: cuenta.estado,
        meses,
        cantidad: meses.length,
        cuota,
        total: cuota * meses.length,
        mensaje: armarRecordatorio({ usuario: u.usuario, nombre: u.nombre || '', meses, cuota, conjunto: conj?.nombre || conjunto, hoy, plantillas: opts.plantillas }),
        // Para que la app muestre la vista previa con plantillas editadas.
        ...variablesRecordatorio({ usuario: u.usuario, nombre: u.nombre || '', meses, cuota, conjunto: conj?.nombre || conjunto, hoy }),
      });
    }
    // Primero quienes deben más.
    out.sort((a, b) => b.cantidad - a.cantidad || a.name.localeCompare(b.name));
    return out;
  }

  /** Deudores de un mes (sin pago confirmado) con teléfono, para recordatorios. */
  async getDebtors(conjunto: string, month: string, year: number, onlyWithPhone = true): Promise<Debtor[]> {
    const { pagos: pagosAll, usuarios } = await this.datosDelAlcance(conjunto);
    const pagos = this.filterPagosByYear(pagosAll, year);
    let users = usuarios.filter((u) => pagaCuota(u));
    if (conjunto) users = users.filter((u) => (u.conjunto || '') === conjunto);

    const debtors = users
      .filter((u) => {
        const userPayments = this.pagosDeUsuario(pagos, u.usuario).filter((p) =>
          (p.concepto || '').toLowerCase().includes(month.toLowerCase()),
        );
        return !userPayments.some((p) => p.estado === 'Confirmado');
      })
      // phone puede venir como número desde RTDB: se normaliza a string.
      .map((u) => ({ name: u.nombre || '', phone: String(u.phone ?? ''), username: u.usuario || '' }));

    if (onlyWithPhone) {
      return debtors.filter((d) => String(d.phone ?? '').replace(/\D/g, '').length >= 10);
    }
    return debtors;
  }

  /**
   * Detecta pagos repetidos: agrupa por (usuario + mes detectado en el concepto
   * + año) y devuelve los grupos con más de un pago. Útil para auditar y limpiar
   * duplicados (p. ej. doble registro accidental). year<=0 => todos los años.
   */
  async getDuplicatePayments(conjunto: string, year: number, isSuperAdmin = false): Promise<DuplicateGroup[]> {
    const { pagos: pagosAll, usuarios } = await this.datosDelAlcance(conjunto, isSuperAdmin);
    let pagos = year > 0 ? this.filterPagosByYear(pagosAll, year) : pagosAll;
    if (!isSuperAdmin && conjunto) {
      const delConjunto = new Set(
        usuarios.filter((u) => (u.conjunto || '') === conjunto).map((u) => u.usuario),
      );
      pagos = pagos.filter((p) => delConjunto.has(p.usuario));
    }

    const nombrePorUsuario = new Map(usuarios.map((u) => [u.usuario, u.nombre || u.usuario]));

    // Agrupa por usuario + mes y año (del concepto) + tipo de recaudo:
    // Administración y un recaudo extra del mismo mes no son un duplicado.
    const grupos = new Map<string, Pago[]>();
    const partes = new Map<string, ReturnType<typeof claveDuplicado>>();
    for (const p of pagos) {
      const c = claveDuplicado(p as any);
      const arr = grupos.get(c.key) || [];
      arr.push(p);
      grupos.set(c.key, arr);
      partes.set(c.key, c);
    }

    const result: DuplicateGroup[] = [];
    for (const [key, arr] of grupos) {
      // Solo cuentan como "duplicado activo" los pagos NO validados por el admin.
      const noValidados = arr.filter((p) => (p as any).dupOk !== true);
      if (noValidados.length < 2) continue;
      const { usuario, mes, anio, fondo } = partes.get(key)!;
      const valores = arr.map((x) => parseFloat(String(x.valor)) || 0);
      const montoExtra = valores.reduce((s, v) => s + v, 0) - Math.max(...valores);
      result.push({
        usuario,
        nombre: nombrePorUsuario.get(usuario) || usuario,
        mes,
        anio,
        fondo,
        count: arr.length,
        montoExtra,
        pagos: arr,
      });
    }
    // Mayor cantidad primero.
    result.sort((a, b) => b.count - a.count);
    return result;
  }

  /** Abreviaturas de meses, en el mismo orden que MONTHS. */
  private static readonly MONTHS_SHORT = [
    'Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun',
    'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic',
  ];

  /** Año embebido en un texto (concepto o fecha), o null. */
  private extractYear(text: string): number | null {
    const m = String(text || '').match(/\b(20\d{2})\b/);
    return m ? parseInt(m[1], 10) : null;
  }

  /** Mes (0-11) de una fecha YYYY-MM-DD o DD/MM/YYYY, o -1. */
  private monthOfFecha(fecha: string): number {
    const f = String(fecha || '');
    if (f.includes('-')) {
      const parts = f.split('T')[0].split('-');
      if (parts.length >= 2) return parseInt(parts[1], 10) - 1;
    } else if (f.includes('/')) {
      const parts = f.split('/');
      if (parts.length >= 2) return parseInt(parts[1], 10) - 1;
    }
    return -1;
  }

  /**
   * Resumen financiero del conjunto para un año: desglose mensual + totales +
   * saldo de caja CON ARRASTRE del saldo acumulado de años anteriores.
   * Replica exactamente los cálculos que hacía kpi.tsx en el cliente.
   */
  async getFinanceSummary(conjunto: string, year: number, isSuperAdmin = false): Promise<FinanceSummary> {
    const { pagos: pagosAll, usuarios } = await this.datosDelAlcance(conjunto, isSuperAdmin);

    // Pagos del conjunto (todos los años), solo Confirmado.
    let pagosConjunto = pagosAll;
    if (!isSuperAdmin && conjunto) {
      pagosConjunto = pagosAll.filter(pagosDelConjunto(usuarios, conjunto));
    }
    // Lo recibido de un pago parcial también es dinero en caja.
    const pagosConfirmados = pagosConjunto.filter(
      (p) => ['confirmado', 'parcial'].includes(String(p.estado || '').toLowerCase()),
    );

    // Reportes del conjunto (gastos/ingresos extra/ajustes). Monto en dato_8.
    const reportes = await this.reports.list({ conjunto });
    const gastos = reportes.filter((r) => (r.tipo || r.dato_7) === 'Gasto');
    const extra = reportes.filter((r) => (r.tipo || r.dato_7) === 'Ingreso Extra');
    const ajustes = reportes.filter((r) => (r.tipo || r.dato_7) === 'Ajuste Caja');
    // Traslados entre cajas: no son ingreso ni gasto, solo mueven saldo.
    const traslados = reportes.filter(esTraslado);
    const montoReporte = (r: any) => parseFloat(String(r.ubicacion ?? r.dato_8 ?? 0)) || 0;
    const fechaReporte = (r: any) => String(r.fecha ?? r.dato_3 ?? '');

    // --- Fondos / cajas separadas ---
    // Catálogo de fondos del conjunto (incluye el flag cajaPropia). Con esto se
    // separa la caja GENERAL (fondos normales) de cada CAJA PROPIA (fondo con
    // saldo independiente). El fondo por defecto (Administración) es siempre la
    // caja general.
    let catalogoFondos: any[] = [];
    try {
      catalogoFondos = await this.funds.list(conjunto || '');
    } catch {
      catalogoFondos = [];
    }
    const normFondo = (s: unknown) => String(s ?? '').trim().toLowerCase();
    const fondoDef = normFondo(DEFAULT_FUND_NAME);
    // Nombres (lowercase) de fondos marcados como caja propia.
    const cajaPropiaNames = new Set<string>(
      catalogoFondos
        .filter((f) => f.cajaPropia === true && normFondo(f.nombre) !== fondoDef)
        .map((f) => normFondo(f.nombre)),
    );
    // Fondo de un pago / reporte (default Administración = caja general).
    const fondoDePago = (p: any) => normFondo((p as any).tipoRecaudo) || fondoDef;
    const fondoDeReporte = (r: any) => normFondo((r as any).fondo ?? r.dato_10) || fondoDef;
    const esCajaPropiaFondo = (name: string) => cajaPropiaNames.has(name);
    // Un movimiento cuenta para la caja GENERAL si su fondo NO es caja propia.
    const pagoEsGeneral = (p: any) => !esCajaPropiaFondo(fondoDePago(p));
    // Efecto de un traslado sobre la caja general (+ entra / − sale / 0).
    const deltaGeneral = (r: any) => deltasTraslado(r, cajaPropiaNames)[CAJA_GENERAL] || 0;
    const reporteEsGeneral = (r: any) => !esCajaPropiaFondo(fondoDeReporte(r));

    // totalUsers = propietarios (criterio del cliente), del conjunto si aplica.
    const totalUsers = usuarios.filter((u) => {
      if ((u.rol || '') !== 'propietario') return false;
      if (!isSuperAdmin && conjunto) return (u.conjunto || '') === conjunto;
      return true;
    }).length;

    // La caja GENERAL excluye los movimientos de fondos con caja propia.
    const pagosGeneral = pagosConfirmados.filter(pagoEsGeneral);
    const gastosGeneral = gastos.filter(reporteEsGeneral);
    const extraGeneral = extra.filter(reporteEsGeneral);
    const ajustesGeneral = ajustes.filter(reporteEsGeneral);

    // --- Saldo inicial (arrastre de años anteriores a `year`) — solo general ---
    const pagosPrev = pagosGeneral.filter((p) => {
      const y = this.extractYear(p.concepto || '');
      return y != null && y < year;
    });
    const sumPrevPagos = pagosPrev.reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0);
    const sumPrev = (arr: any[]) =>
      arr
        .filter((r) => {
          const y = this.extractYear(fechaReporte(r));
          return y != null && y < year;
        })
        .reduce((s, r) => s + montoReporte(r), 0);
    const trasladosPrevGeneral = traslados
      .filter((r) => {
        const y = this.extractYear(fechaReporte(r));
        return y != null && y < year;
      })
      .reduce((s, r) => s + deltaGeneral(r), 0);
    const saldoInicial =
      sumPrevPagos + sumPrev(extraGeneral) + sumPrev(ajustesGeneral) - sumPrev(gastosGeneral) + trasladosPrevGeneral;

    // --- Pagos/reportes del año seleccionado (caja general) ---
    const pagosYear = pagosGeneral.filter((p) => this.esDelAnio(p, year));
    const inYear = (arr: any[]) =>
      arr.filter((r) => fechaReporte(r).includes(String(year)));
    const gastosYear = inYear(gastosGeneral);
    const extraYear = inYear(extraGeneral);
    const ajustesYear = inYear(ajustesGeneral);
    const trasladosYear = inYear(traslados);

    // --- Desglose mensual ---
    const monthlyData: FinanceMonth[] = MONTHS.map((monthFull, idx) => {
      const monthLower = monthFull.toLowerCase();

      const monthPayments = pagosYear.filter((p) =>
        (p.concepto || '').toLowerCase().includes(monthLower),
      );
      const monthIncomeCuotas = monthPayments.reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0);
      const uniquePayers = new Set(monthPayments.map((p) => p.usuario || '')).size;
      const recaudoPercent = totalUsers > 0 ? Math.round((uniquePayers / totalUsers) * 100) : 0;

      const monthExtra = extraYear
        .filter((r) => this.monthOfFecha(fechaReporte(r)) === idx)
        .reduce((s, r) => s + montoReporte(r), 0);
      const monthExpenses = gastosYear
        .filter((r) => this.monthOfFecha(fechaReporte(r)) === idx)
        .reduce((s, r) => s + montoReporte(r), 0);
      const monthAjuste = ajustesYear
        .filter((r) => this.monthOfFecha(fechaReporte(r)) === idx)
        .reduce((s, r) => s + montoReporte(r), 0);

      const monthTraslado = trasladosYear
        .filter((r) => this.monthOfFecha(fechaReporte(r)) === idx)
        .reduce((s, r) => s + deltaGeneral(r), 0);

      const income = monthIncomeCuotas + monthExtra;
      const balance = income - monthExpenses + monthAjuste;

      return {
        month: PaymentsService.MONTHS_SHORT[idx],
        monthFull,
        income,
        expenses: monthExpenses,
        ajuste: monthAjuste,
        traslado: monthTraslado,
        balance,
        recaudoPercent,
        saldoCaja: 0, // se calcula abajo con arrastre
      };
    });

    // Saldo de caja acumulado, arrancando desde el saldo inicial (arrastre).
    let saldoAcumulado = saldoInicial;
    for (const m of monthlyData) {
      // Los traslados mueven saldo, pero no son resultado del mes (balance).
      saldoAcumulado += m.balance + m.traslado;
      m.saldoCaja = saldoAcumulado;
    }

    const totalIncome = monthlyData.reduce((s, m) => s + m.income, 0);
    const totalExpenses = monthlyData.reduce((s, m) => s + m.expenses, 0);
    const totalAjuste = monthlyData.reduce((s, m) => s + m.ajuste, 0);
    const totalTraslado = monthlyData.reduce((s, m) => s + m.traslado, 0);
    const totalBalance = totalIncome - totalExpenses + totalAjuste;
    const saldoCaja = monthlyData.length ? monthlyData[monthlyData.length - 1].saldoCaja : saldoInicial;

    // Saldo de hoy: TODO lo que entró y salió, sin mirar el año. saldoCaja cierra
    // en el año consultado, así que un mes pagado por adelantado (ene 2027) no
    // estaba en el saldo de 2026 pero sí en el de 2027 (OBS-36).
    const sumaPagos = (arr: any[]) => arr.reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0);
    const sumaReportes = (arr: any[]) => arr.reduce((s, r) => s + montoReporte(r), 0);
    const saldoTotal =
      sumaPagos(pagosGeneral) + sumaReportes(extraGeneral) + sumaReportes(ajustesGeneral) -
      sumaReportes(gastosGeneral) + traslados.reduce((s, r) => s + deltaGeneral(r), 0);

    // --- Recaudo por mes de INGRESO (según la fecha del pago, no el concepto) ---
    // Cuotas confirmadas cuya FECHA cae en el año seleccionado (independiente del
    // mes que paga el propietario) + ingresos extra por su fecha. Incluye TODO el
    // dinero recibido (general + cajas propias): es una vista de ingresos, no de saldo.
    const cuotasDelAnioPorFecha = pagosConfirmados.filter(
      (p) => this.extractYear(String(p.fecha || '')) === year,
    );
    const extraDelAnio = inYear(extra); // todos los ingresos extra del año (incl. cajas propias)
    const recaudoPorMes: RecaudoMes[] = MONTHS.map((monthFull, idx) => {
      const cuotas = cuotasDelAnioPorFecha
        .filter((p) => this.monthOfFecha(String(p.fecha || '')) === idx)
        .reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0);
      const count = cuotasDelAnioPorFecha.filter(
        (p) => this.monthOfFecha(String(p.fecha || '')) === idx,
      ).length;
      const extra = extraDelAnio
        .filter((r) => this.monthOfFecha(fechaReporte(r)) === idx)
        .reduce((s, r) => s + montoReporte(r), 0);
      return {
        month: PaymentsService.MONTHS_SHORT[idx],
        monthFull,
        cuotas,
        extra,
        total: cuotas + extra,
        count,
      };
    });

    // --- Desglose por FONDO (tipo de recaudo) del año seleccionado ---
    // Recaudado = cuotas confirmadas DEL año (por concepto, igual que «Ingresos»:
    // un mes de 2027 pagado en 2026 cuenta en 2027) + ingresos extra, por su
    // fondo. Gastado = gastos del año por su fondo. Se cruza con el catálogo de
    // fondos del conjunto (incluye meta y visibilidad). Aquí se consideran TODOS
    // los fondos (general y cajas propias) usando el nombre canónico del fondo.
    const nombreFondoPago = (p: any) => (String((p as any).tipoRecaudo ?? '').trim() || DEFAULT_FUND_NAME);
    const nombreFondoReporte = (r: any) => (String((r as any).fondo ?? r.dato_10 ?? '').trim() || DEFAULT_FUND_NAME);

    // Acumuladores por nombre de fondo (del año seleccionado).
    const recaudadoPorFondo = new Map<string, number>();
    const gastadoPorFondo = new Map<string, number>();
    const extraYearAll = inYear(extra);
    const gastosYearAll = inYear(gastos);

    for (const p of this.pagosDelAnio(pagosConfirmados, year)) {
      const f = nombreFondoPago(p);
      recaudadoPorFondo.set(f, (recaudadoPorFondo.get(f) || 0) + (parseFloat(String(p.valor)) || 0));
    }
    for (const r of extraYearAll) {
      const f = nombreFondoReporte(r);
      recaudadoPorFondo.set(f, (recaudadoPorFondo.get(f) || 0) + montoReporte(r));
    }
    for (const r of gastosYearAll) {
      const f = nombreFondoReporte(r);
      gastadoPorFondo.set(f, (gastadoPorFondo.get(f) || 0) + montoReporte(r));
    }
    // Traslados del año por fondo: el origen entrega (−), el destino recibe (+).
    const trasladadoPorFondo = new Map<string, number>();
    for (const r of trasladosYear) {
      const m = montoReporte(r);
      const desde = nombreFondoReporte(r);
      const hacia = String(r.fondoDestino ?? '').trim() || DEFAULT_FUND_NAME;
      if (desde.toLowerCase() === hacia.toLowerCase()) continue;
      trasladadoPorFondo.set(desde, (trasladadoPorFondo.get(desde) || 0) - m);
      trasladadoPorFondo.set(hacia, (trasladadoPorFondo.get(hacia) || 0) + m);
    }

    // Une catálogo + fondos que aparezcan en los datos aunque no estén en el catálogo.
    const nombresFondos = new Set<string>([
      ...catalogoFondos.map((f) => String(f.nombre)),
      ...recaudadoPorFondo.keys(),
      ...gastadoPorFondo.keys(),
      ...trasladadoPorFondo.keys(),
    ]);

    const porFondo = Array.from(nombresFondos).map((nombre) => {
      const cat = catalogoFondos.find((f) => String(f.nombre).toLowerCase() === nombre.toLowerCase());
      const recaudado = recaudadoPorFondo.get(nombre) || 0;
      const gastado = gastadoPorFondo.get(nombre) || 0;
      const trasladado = trasladadoPorFondo.get(nombre) || 0;
      const metaMensual = Number(cat?.metaMensual) || 0;
      const esDefault = cat?.esDefault === true || nombre.toLowerCase() === DEFAULT_FUND_NAME.toLowerCase();
      return {
        id: cat?.id || nombre,
        nombre,
        esDefault,
        visibleParaPropietario: cat ? cat.visibleParaPropietario !== false : true,
        cajaPropia: !esDefault && esCajaPropiaFondo(normFondo(nombre)),
        metaMensual,
        // Meta del año = meta mensual x 12 (para comparar contra lo recaudado en el año).
        metaAnual: metaMensual * 12,
        recaudado,
        gastado,
        trasladado,
        neto: recaudado - gastado,
      };
    }).sort((a, b) => {
      if (a.esDefault && !b.esDefault) return -1;
      if (!a.esDefault && b.esDefault) return 1;
      return a.nombre.localeCompare(b.nombre);
    });

    // --- Cajas separadas (una por fondo con cajaPropia) con saldo y arrastre ---
    // Cada caja acumula: cuotas confirmadas (por concepto del año) + ingresos
    // extra − gastos + ajustes, de su propio fondo, con arrastre de años previos.
    const cajas = catalogoFondos
      .filter((f) => f.cajaPropia === true && normFondo(f.nombre) !== fondoDef)
      .map((f) => {
        const nombre = String(f.nombre);
        const target = normFondo(nombre);
        const pagosDe = pagosConfirmados.filter((p) => fondoDePago(p) === target);
        const extraDe = extra.filter((r) => fondoDeReporte(r) === target);
        const gastosDe = gastos.filter((r) => fondoDeReporte(r) === target);
        const ajustesDe = ajustes.filter((r) => fondoDeReporte(r) === target);
        // Traslados que tocan esta caja (entran o salen).
        const deltaCaja = (r: any) => deltasTraslado(r, cajaPropiaNames)[target] || 0;
        const trasladosPrevCaja = traslados
          .filter((r) => { const y = this.extractYear(fechaReporte(r)); return y != null && y < year; })
          .reduce((s, r) => s + deltaCaja(r), 0);
        const trasladosAnioCaja = trasladosYear.reduce((s, r) => s + deltaCaja(r), 0);

        // Arrastre (años < year): pagos por concepto; reportes por fecha.
        const prevPagos = pagosDe
          .filter((p) => { const y = this.extractYear(p.concepto || ''); return y != null && y < year; })
          .reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0);
        const sumPrevDe = (arr: any[]) =>
          arr.filter((r) => { const y = this.extractYear(fechaReporte(r)); return y != null && y < year; })
             .reduce((s, r) => s + montoReporte(r), 0);
        const saldoInicialCaja =
          prevPagos + sumPrevDe(extraDe) + sumPrevDe(ajustesDe) - sumPrevDe(gastosDe) + trasladosPrevCaja;

        // Movimiento del año seleccionado.
        const pagosAnio = pagosDe
          .filter((p) => this.esDelAnio(p, year))
          .reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0);
        const inYearSumDe = (arr: any[]) =>
          arr.filter((r) => fechaReporte(r).includes(String(year)))
             .reduce((s, r) => s + montoReporte(r), 0);
        const ingresosAnio = pagosAnio + inYearSumDe(extraDe);
        const gastosAnioCaja = inYearSumDe(gastosDe);
        const ajusteAnioCaja = inYearSumDe(ajustesDe);
        const saldoCajaPropia = saldoInicialCaja + ingresosAnio - gastosAnioCaja + ajusteAnioCaja + trasladosAnioCaja;
        const saldoTotalCaja =
          sumaPagos(pagosDe) + sumaReportes(extraDe) + sumaReportes(ajustesDe) - sumaReportes(gastosDe) +
          traslados.reduce((s, r) => s + deltaCaja(r), 0);

        return {
          id: f.id || nombre,
          nombre,
          saldoInicial: saldoInicialCaja,
          ingresos: ingresosAnio,
          gastos: gastosAnioCaja,
          ajuste: ajusteAnioCaja,
          traslados: trasladosAnioCaja,
          usoRestringido: f.usoRestringido === true,
          saldoCaja: saldoCajaPropia,
          saldoTotal: saldoTotalCaja,
        };
      })
      .sort((a, b) => a.nombre.localeCompare(b.nombre));

    const fondoDeTraslado = (v: unknown) => String(v ?? '').trim() || DEFAULT_FUND_NAME;
    const trasladosLista = trasladosYear
      .map((r) => ({
        id: String(r.id ?? ''),
        fecha: fechaReporte(r),
        desde: fondoDeTraslado(r.fondo ?? r.dato_10),
        hacia: fondoDeTraslado(r.fondoDestino),
        monto: montoReporte(r),
        motivo: String(r.descripcion ?? ''),
        prestamo: r.prestamo === true,
        devuelto: r.devuelto === true,
        fechaDevolucion: String(r.fechaDevolucion ?? ''),
        devuelveA: String(r.devuelveA ?? ''),
        soporte: String(r.soporte ?? ''),
      }))
      .sort((a, b) => b.fecha.localeCompare(a.fecha));
    const pendientes = prestamosPendientes(traslados).map((r) => ({
      id: String(r.id ?? ''),
      fecha: fechaReporte(r),
      desde: fondoDeTraslado(r.fondo ?? r.dato_10),
      hacia: fondoDeTraslado(r.fondoDestino),
      monto: montoReporte(r),
      fechaDevolucion: String(r.fechaDevolucion ?? ''),
      motivo: String(r.descripcion ?? ''),
    }));

    // --- Ingresos por concepto: 6 meses que terminan en el mes actual (o en
    // diciembre si se mira un año pasado), por la fecha del pago. ---
    const hoyF = hoyISO();
    const finYm = String(year) === hoyF.slice(0, 4) ? hoyF.slice(0, 7) : `${year}-12`;
    const [fy, fm] = finYm.split('-').map(Number);
    const meses6 = Array.from({ length: 6 }, (_, i) => {
      const d = new Date(Date.UTC(fy, fm - 1 - (5 - i), 1));
      return { ym: d.toISOString().slice(0, 7), idx: d.getUTCMonth() };
    });
    const nombreFondo = (raw: unknown) => {
      const n = normFondo(raw) || fondoDef;
      const f = catalogoFondos.find((x) => normFondo(x.nombre) === n);
      return f ? String(f.nombre) : n === fondoDef ? DEFAULT_FUND_NAME : String(raw || DEFAULT_FUND_NAME).trim();
    };
    const ingresosPorConcepto = meses6.map(({ ym, idx }) => {
      const porFondo: Record<string, number> = {};
      for (const p of pagosConfirmados) {
        if (!String(p.fecha || '').startsWith(ym)) continue;
        const k = nombreFondo((p as any).tipoRecaudo);
        porFondo[k] = (porFondo[k] || 0) + (parseFloat(String(p.valor)) || 0);
      }
      for (const r of extra) {
        if (!fechaReporte(r).startsWith(ym)) continue;
        const k = nombreFondo((r as any).fondo ?? r.dato_10);
        porFondo[k] = (porFondo[k] || 0) + montoReporte(r);
      }
      const total = Object.values(porFondo).reduce((a, b) => a + b, 0);
      return { mes: ym, label: PaymentsService.MONTHS_SHORT[idx], total, porFondo };
    });

    // --- Movimientos recientes del año (ingresos, gastos y traslados) ---
    const cajaDeFondoNombre = (raw: unknown) => {
      const n = normFondo(raw) || fondoDef;
      return cajaPropiaNames.has(n) ? nombreFondo(raw) : 'Caja general';
    };
    const movimientos: FinanceSummary['movimientos'] = [
      ...pagosConfirmados
        .filter((p) => this.extractYear(String(p.fecha || '')) === year)
        .map((p) => ({
          tipo: 'Ingreso' as const,
          descripcion: `${String(p.concepto || 'Pago')}${(p as any).usuario ? ` · ${(p as any).usuario}` : ''}`,
          caja: cajaDeFondoNombre((p as any).tipoRecaudo),
          fecha: String(p.fecha || '').slice(0, 10),
          monto: parseFloat(String(p.valor)) || 0,
        })),
      ...inYear(extra).map((r) => ({
        tipo: 'Ingreso' as const,
        descripcion: String((r as any).titulo || (r as any).descripcion || 'Ingreso extra'),
        caja: cajaDeFondoNombre((r as any).fondo ?? r.dato_10),
        fecha: fechaReporte(r).slice(0, 10),
        monto: montoReporte(r),
      })),
      ...inYear(gastos).map((r) => ({
        tipo: 'Gasto' as const,
        descripcion: String((r as any).titulo || (r as any).descripcion || 'Gasto'),
        caja: cajaDeFondoNombre((r as any).fondo ?? r.dato_10),
        fecha: fechaReporte(r).slice(0, 10),
        monto: montoReporte(r),
      })),
      ...trasladosLista.map((t) => ({
        tipo: 'Traslado' as const,
        descripcion: `${t.desde} → ${t.hacia}${t.motivo ? ` · ${t.motivo}` : ''}`,
        caja: `${t.desde} → ${t.hacia}`,
        fecha: String(t.fecha || '').slice(0, 10),
        monto: t.monto,
      })),
    ]
      .filter((m) => m.monto > 0)
      .sort((a, b) => b.fecha.localeCompare(a.fecha))
      .slice(0, 25);

    return {
      monthlyData,
      recaudoPorMes,
      ingresosPorConcepto,
      movimientos,
      totals: { totalIncome, totalExpenses, totalAjuste, totalBalance, totalTraslado, saldoCaja, saldoTotal },
      saldoInicial,
      totalUsers,
      porFondo,
      cajas,
      traslados: trasladosLista,
      prestamosPendientes: pendientes,
    };
  }

  // ==================== RECORDATORIOS DE MORA: contexto ====================

  private static readonly RECORDATORIOS_ROOT = 'recordatorios_mora';

  /**
   * Lo que se necesita para decidir a quién recordarle hoy (ver
   * notifications/recordatorios.rules): último recordatorio de cada usuario,
   * quién tiene un pago por confirmar y quién está al día con su acuerdo.
   */
  async contextoRecordatorios(conjunto: string): Promise<{
    ultimos: Record<string, number>;
    porConfirmar: Set<string>;
    acuerdoAlDia: Set<string>;
  }> {
    const n = (x: unknown) => String(x ?? '').trim().toLowerCase();
    const [pagosAll, usuarios, ultimosRaw, acuerdosRaw] = await Promise.all([
      this.readCollection<Pago>('pagos'),
      this.readCollection<Usuario>('usuarios'),
      this.firebase.db().ref(`${PaymentsService.RECORDATORIOS_ROOT}/${this.safeKey(n(conjunto))}`).get().then((x) => x.val() || {}).catch(() => ({})),
      this.firebase.db().ref('mirror/acuerdos').get().then((x) => x.val() || {}).catch(() => ({})),
    ]);
    const ultimos: Record<string, number> = {};
    for (const [k, v] of Object.entries(ultimosRaw as Record<string, any>)) {
      const usuario = n((v as any)?.usuario || k);
      const at = Number((v as any)?.at ?? v);
      if (usuario && Number.isFinite(at)) ultimos[usuario] = at;
    }
    const delConjunto = usuarios.filter((u) => n(u.conjunto) === n(conjunto));
    const porConfirmar = new Set<string>();
    for (const u of delConjunto) {
      const pendiente = this.pagosDeUsuario(pagosAll, u.usuario).some((p: any) => {
        const e = n(p.estado);
        return e === 'pendiente' || e === 'parcial' || e === 'por confirmar' || e === 'en revisión' || e === 'en revision';
      });
      if (pendiente) porConfirmar.add(n(u.usuario));
    }
    const hoy = hoyISO();
    const acuerdoAlDiaSet = new Set<string>();
    for (const a of Object.values(acuerdosRaw as Record<string, any>)) {
      if (n(a?.conjunto) !== n(conjunto)) continue;
      if (acuerdoAlDia(a, hoy)) acuerdoAlDiaSet.add(n(a?.usuario));
    }
    return { ultimos, porConfirmar, acuerdoAlDia: acuerdoAlDiaSet };
  }

  /** Marca a quiénes se les acaba de encolar un recordatorio (para la regla de 7 días). */
  async marcarRecordados(conjunto: string, usuarios: string[], jobId = ''): Promise<void> {
    if (!usuarios.length) return;
    const n = (x: unknown) => String(x ?? '').trim().toLowerCase();
    const base = `${PaymentsService.RECORDATORIOS_ROOT}/${this.safeKey(n(conjunto))}`;
    const at = Date.now();
    const updates: Record<string, any> = {};
    for (const u of usuarios) updates[`${base}/${this.safeKey(n(u))}`] = { usuario: n(u), at, jobId };
    await this.firebase.db().ref().update(updates);
  }

  // ==================== TRASLADOS ENTRE CAJAS ====================

  /**
   * Saldo de hoy de cada caja del conjunto: { general, [fondo en minúscula] }.
   * Es el mismo saldo que muestra Finanzas: todos los años, incluidos los meses
   * pagados por adelantado.
   */
  private async saldosDeCajas(conjunto: string): Promise<{ saldos: Record<string, number>; fondos: any[] }> {
    const anio = parseInt(hoyISO().slice(0, 4), 10);
    const resumen = await this.getFinanceSummary(conjunto, anio, false);
    const saldos: Record<string, number> = { [CAJA_GENERAL]: resumen.totals.saldoTotal };
    for (const c of resumen.cajas) saldos[String(c.nombre).trim().toLowerCase()] = c.saldoTotal;
    let fondos: any[] = [];
    try {
      fondos = await this.funds.list(conjunto);
    } catch {
      fondos = [];
    }
    return { saldos, fondos };
  }

  /**
   * Registra un traslado entre cajas (o un préstamo). Valida que el origen tenga
   * saldo, que sean cajas distintas y, si el origen es de uso restringido, que
   * traiga soporte. No es ingreso ni gasto: solo mueve saldo.
   */
  async createTraslado(dto: {
    conjunto: string;
    desde: string;
    hacia: string;
    monto: number;
    motivo: string;
    fecha?: string;
    soporte?: string;
    prestamo?: boolean;
    fechaDevolucion?: string;
    entreCuentas?: boolean;
    usuario?: string;
  }): Promise<{ success: boolean; message?: string; id?: string }> {
    const conjunto = String(dto.conjunto || '').trim();
    if (!conjunto) return { success: false, message: 'Debes indicar el conjunto.' };
    const { saldos, fondos } = await this.saldosDeCajas(conjunto);
    const cajasPropias = new Set<string>(
      fondos.filter((f) => f.cajaPropia === true && f.esDefault !== true).map((f) => String(f.nombre).trim().toLowerCase()),
    );
    // La caja general se identifica con el fondo por defecto.
    const nombreCaja = (v: unknown) => {
      const n = String(v ?? '').trim();
      return !n || n.toLowerCase() === CAJA_GENERAL ? DEFAULT_FUND_NAME : n;
    };
    const desde = nombreCaja(dto.desde);
    const hacia = nombreCaja(dto.hacia);
    const cajaDesde = cajaDeFondo(desde, cajasPropias);
    const cajaHacia = cajaDeFondo(hacia, cajasPropias);
    const fondoOrigen = fondos.find((f) => String(f.nombre).trim().toLowerCase() === desde.toLowerCase());
    const error = validarTraslado({
      desde: cajaDesde,
      hacia: cajaHacia,
      monto: Number(dto.monto),
      motivo: dto.motivo,
      soporte: dto.soporte,
      saldoOrigen: saldos[cajaDesde] ?? 0,
      origenRestringido: fondoOrigen?.usoRestringido === true,
      prestamo: dto.prestamo === true,
      fechaDevolucion: dto.fechaDevolucion,
    });
    if (error) return { success: false, message: error };

    const fecha = /^\d{4}-\d{2}-\d{2}$/.test(String(dto.fecha || '')) ? String(dto.fecha) : hoyISO();
    const motivo = String(dto.motivo || '').trim().slice(0, 300);
    const id = `traslado_${Date.now()}`;
    return this.reports.create({
      id,
      titulo: `${dto.prestamo ? 'Préstamo' : 'Traslado'}: ${desde} → ${hacia}`,
      fecha,
      usuario: String(dto.usuario || ''),
      descripcion: motivo,
      conjunto,
      tipo: TIPO_TRASLADO,
      ubicacion: String(Math.round(Number(dto.monto))),
      estado: 'Registrado',
      fondo: desde,
      fondoDestino: hacia,
      soporte: String(dto.soporte || '').trim(),
      prestamo: dto.prestamo === true,
      fechaDevolucion: dto.prestamo === true ? String(dto.fechaDevolucion || '') : '',
      entreCuentas: dto.entreCuentas === true,
    });
  }

  /**
   * Devuelve un préstamo entre cajas: crea el traslado de reverso (destino →
   * origen) y marca el préstamo como devuelto. El préstamo nunca se edita ni se borra.
   */
  async devolverPrestamo(conjunto: string, id: string, usuario: string): Promise<{ success: boolean; message?: string; id?: string }> {
    const reportes = await this.reports.list({ conjunto });
    const r = reportes.find((x) => String(x.id) === String(id));
    if (!r || !esTraslado(r)) return { success: false, message: 'El préstamo no existe.' };
    if (r.prestamo !== true) return { success: false, message: 'Ese traslado no es un préstamo.' };
    if (r.devuelto === true) return { success: false, message: 'Ese préstamo ya fue devuelto.' };
    const { saldos, fondos } = await this.saldosDeCajas(conjunto);
    const cajasPropias = new Set<string>(
      fondos.filter((f) => f.cajaPropia === true && f.esDefault !== true).map((f) => String(f.nombre).trim().toLowerCase()),
    );
    const cajaQueDevuelve = cajaDeFondo(r.fondoDestino, cajasPropias);
    if (montoDe(r) > (saldos[cajaQueDevuelve] ?? 0)) {
      return { success: false, message: 'La caja que debe devolver no tiene saldo suficiente.' };
    }
    const reverso = reversoDePrestamo(r, hoyISO(), usuario);
    const nuevoId = `traslado_${Date.now()}`;
    const res = await this.reports.create({ id: nuevoId, ...reverso });
    if (!res.success) return res;
    await this.reports.update(String(r.id), { devuelto: true, devueltoCon: nuevoId });
    return { success: true, id: nuevoId, message: 'Préstamo devuelto.' };
  }

  // ==================== ESCRITURAS (Fase 2, a RTDB) ====================

  private safeKey(raw: unknown, fallbackIndex = 0): string {
    const s = (raw == null ? '' : String(raw)).trim();
    if (!s) return `row_${fallbackIndex}`;
    return s.replace(/[.#$/\[\]]/g, '_');
  }

  /** Crea uno o varios pagos (uno por mes) en mirror/pagos. Devuelve los ids creados. */
  // -------------------- Pago de meses (varios años) --------------------
  //
  // Reglas (definidas con el negocio):
  //  - Se puede pagar hasta DICIEMBRE DEL AÑO SIGUIENTE.
  //  - Los meses de ADMINISTRACIÓN (fondo por defecto) se pagan SEGUIDOS,
  //    empezando por el más antiguo pendiente (aplica igual al propietario y al admin).
  //  - Los tipos de recaudo EXTRA (cualquier otro fondo) se pueden pagar en
  //    cualquier mes, sin control de meses vencidos: sin orden y con saltos.
  //  - Un mes pagado o en revisión no se puede volver a registrar.
  //  - Los meses futuros se cobran con la cuota vigente (si la cuota cambia,
  //    la administración ajusta la diferencia).

  private static readonly MESES_ES = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
  ];

  /** Índice absoluto de un mes: año*12 + mes(0..11). */
  private idxDe(anio: number, mes: number): number {
    return anio * 12 + mes;
  }

  private mesIndex(nombre: string): number {
    const n = String(nombre || '').trim().toLowerCase();
    return PaymentsService.MESES_ES.findIndex((m) => m.toLowerCase() === n);
  }

  /**
   * Meses cubiertos por los pagos de un usuario: 'pagado' (Confirmado) o
   * 'revision' (Pendiente / Procesando). El mes y el año salen del concepto.
   */
  private async coberturaDe(usuario: string, fondo?: string): Promise<Map<number, 'pagado' | 'revision'>> {
    const pagos = await this.pagosDe(usuario);
    const out = new Map<number, 'pagado' | 'revision'>();
    // Cada fondo (tipo de recaudo) tiene su propia cobertura: pagar marzo de
    // Administración no cubre marzo de otro fondo.
    const normF = (f: unknown) => String(f || DEFAULT_FUND_NAME).trim().toLowerCase();
    const objetivo = normF(fondo);
    for (const p of this.pagosDeUsuario(pagos, usuario)) {
      if (normF((p as any).tipoRecaudo) !== objetivo) continue;
      const est = String(p.estado || '').toLowerCase();
      const tipo = est === 'confirmado' ? 'pagado' : est === 'pendiente' || est === 'procesando' || est === 'parcial' ? 'revision' : null;
      if (!tipo) continue;
      const c = String(p.concepto || '').toLowerCase();
      const anios = Array.from(new Set((c.match(/\b20\d{2}\b/g) || []).map(Number)));
      const meses = PaymentsService.MESES_ES.map((m, i) => (c.includes(m.toLowerCase()) ? i : -1)).filter((i) => i >= 0);
      for (const a of anios) {
        for (const m of meses) {
          const k = this.idxDe(a, m);
          if (out.get(k) !== 'pagado') out.set(k, tipo);
        }
      }
    }
    return out;
  }

  /**
   * Meses que un propietario puede pagar, para el selector de la app: desde su
   * ingreso (o enero del año actual) hasta diciembre del año siguiente, con el
   * estado de cada mes, el primero pagable y hasta cuándo está al día.
   */
  async getPayableMonths(usuario: string, fondo?: string): Promise<{
    usuario: string;
    cuota: number;
    meses: Array<{ anio: number; mes: string; idx: number; estado: 'pagado' | 'revision' | 'pendiente' | 'disponible' | 'noAplica' }>;
    primeroPagable: { anio: number; mes: string } | null;
    pagadoHasta: { anio: number; mes: string } | null;
    maxAnio: number;
    /** true en recaudos extra: los meses se eligen sueltos, sin orden. */
    libre: boolean;
  }> {
    const hoy = new Date();
    const curY = hoy.getFullYear();
    const curIdx = this.idxDe(curY, hoy.getMonth());
    const [u, pagosAll] = await Promise.all([this.usuarioDe(usuario), this.pagosDe(usuario)]);
    // El inicio es de la cuota de administración: en un recaudo extra solo
    // cuenta la fecha de ingreso (pagar administración no fija su inicio).
    const esAdmin = !String(fondo || '').trim() || String(fondo).trim().toLowerCase() === DEFAULT_FUND_NAME.toLowerCase();
    const ingreso = this.inicioCobro(u, esAdmin ? pagosAll : undefined);
    // Inicio: mes de ingreso (o el inferido de sus pagos), sin ir más de 3 años atrás.
    let inicio = ingreso ? this.idxDe(ingreso.year, ingreso.monthIndex) : this.idxDe(curY, 0);
    inicio = Math.max(inicio, this.idxDe(curY - 3, 0));
    const fin = this.idxDe(curY + 1, 11);
    const cob = await this.coberturaDe(usuario, fondo);
    const graciaActiva = await this.graciaActivaDe(String(u?.conjunto || ''), hoy);

    const desde = this.idxDe(Math.floor(Math.min(inicio, this.idxDe(curY, 0)) / 12), 0);
    const meses: Array<{ anio: number; mes: string; idx: number; estado: any }> = [];
    let primero: number | null = null;
    for (let i = desde; i <= fin; i++) {
      let estado: string;
      if (i < inicio) estado = 'noAplica';
      else if (cob.has(i)) estado = cob.get(i)!;
      // 'pendiente' = vencido: el mes en curso solo después de la gracia (regla única).
      else estado = mesSinPagoVencido(i, curIdx, graciaActiva) ? 'pendiente' : 'disponible';
      if (primero === null && i >= inicio && !cob.has(i)) primero = i;
      meses.push({ anio: Math.floor(i / 12), mes: PaymentsService.MESES_ES[i % 12], idx: i, estado });
    }
    const aPer = (i: number) => ({ anio: Math.floor(i / 12), mes: PaymentsService.MESES_ES[i % 12] });
    const pagadoHastaIdx = primero === null ? fin : primero - 1;

    let cuota = 0;
    try {
      const conjuntos = await this.firebase.liveValues<any>('mirror/conjuntos');
      const conj = String(u?.conjunto || '').trim().toLowerCase();
      const c = conjuntos.find((x) => String(x?.nombre || '').trim().toLowerCase() === conj || String(x?.id || '').trim().toLowerCase() === conj);
      // La tarifa de la unidad (o la base si no tiene / está inactiva).
      // Inquilino: la tarifa es la de la unidad (su propietario).
      const dueno = String((u as any)?.inquilino?.propietario || '').trim();
      const perfil = dueno && String((u as any)?.rol || '').toLowerCase() === 'inquilino'
        ? (await this.readCollection<Usuario>('usuarios')).find((x) => String(x.usuario).toLowerCase() === dueno.toLowerCase()) || u
        : u;
      cuota = c ? tarifaDeUsuario(c, perfil).valor : 0;
    } catch {
      /* sin cuota configurada */
    }

    return {
      usuario,
      cuota,
      meses,
      primeroPagable: primero === null ? null : aPer(primero),
      pagadoHasta: pagadoHastaIdx >= inicio ? aPer(pagadoHastaIdx) : null,
      maxAnio: curY + 1,
      libre: this.esRecaudoExtra(fondo),
    };
  }

  /** Recaudo extra = cualquier fondo distinto al de Administración (el por defecto). */
  private esRecaudoExtra(fondo?: string): boolean {
    const f = String(fondo || DEFAULT_FUND_NAME).trim().toLowerCase();
    return f !== DEFAULT_FUND_NAME.toLowerCase();
  }

  /**
   * Valida y normaliza los periodos a pagar. Devuelve los periodos ordenados o
   * un mensaje de error claro para mostrar en la app.
   */
  async validarPeriodos(
    usuario: string,
    periodos: Array<{ mes: string; anio: number }>,
    fondo?: string,
  ): Promise<{ ok: true; periodos: Array<{ mes: string; anio: number }> } | { ok: false; message: string }> {
    if (!Array.isArray(periodos) || periodos.length === 0) return { ok: false, message: 'Selecciona al menos un mes.' };
    const idxs: number[] = [];
    for (const p of periodos) {
      const m = this.mesIndex(p?.mes);
      const a = Number(p?.anio);
      if (m < 0 || !Number.isInteger(a)) return { ok: false, message: `Mes inválido: ${p?.mes} ${p?.anio}.` };
      idxs.push(this.idxDe(a, m));
    }
    const unicos = Array.from(new Set(idxs)).sort((x, y) => x - y);
    const nombre = (i: number) => `${PaymentsService.MESES_ES[i % 12]} ${Math.floor(i / 12)}`;

    const info = await this.getPayableMonths(usuario, fondo);
    const fin = this.idxDe(info.maxAnio, 11);
    if (unicos[unicos.length - 1] > fin) {
      return { ok: false, message: `Solo se puede pagar hasta diciembre de ${info.maxAnio}.` };
    }
    const porIdx = new Map(info.meses.map((m) => [m.idx, m.estado]));
    for (const i of unicos) {
      const est = porIdx.get(i);
      if (est === 'pagado' || est === 'revision') return { ok: false, message: `${nombre(i)} ya está pagado o en revisión.` };
      if (est === 'noAplica' || est === undefined) return { ok: false, message: `${nombre(i)} no se puede pagar.` };
    }
    // Recaudos extra: cualquier mes, sin exigir meses seguidos ni el más antiguo pendiente.
    if (info.libre) {
      return { ok: true, periodos: unicos.map((i) => ({ mes: PaymentsService.MESES_ES[i % 12], anio: Math.floor(i / 12) })) };
    }
    for (let k = 1; k < unicos.length; k++) {
      if (unicos[k] !== unicos[k - 1] + 1) return { ok: false, message: 'Los meses deben ser seguidos, sin saltos.' };
    }
    if (info.primeroPagable) {
      const primero = this.idxDe(info.primeroPagable.anio, this.mesIndex(info.primeroPagable.mes));
      if (unicos[0] !== primero) {
        return { ok: false, message: `Primero se debe pagar ${info.primeroPagable.mes} ${info.primeroPagable.anio}.` };
      }
    }
    return { ok: true, periodos: unicos.map((i) => ({ mes: PaymentsService.MESES_ES[i % 12], anio: Math.floor(i / 12) })) };
  }

  /**
   * Datos del recibo de uno o varios pagos (p. ej. los meses registrados juntos),
   * leídos de RTDB. El recibo se arma en el servidor a partir de los pagos
   * reales: el cliente solo indica los ids (no puede inventar montos ni nombres).
   *
   * Devuelve también `usuario` y `conjunto` para que el controller verifique
   * que quien lo pide puede verlo.
   */
  async buildReceiptData(ids: string[]): Promise<
    | { ok: true; data: ReceiptData; usuario: string; conjunto: string }
    | { ok: false; message: string }
  > {
    const unicos = Array.from(new Set((ids || []).map((x) => String(x || '').trim()).filter(Boolean)));
    if (unicos.length === 0) return { ok: false, message: 'Indica al menos un pago.' };
    if (unicos.length > 36) return { ok: false, message: 'Demasiados pagos para un recibo.' };

    const todos = (await this.firebase.liveVal<Record<string, any>>('mirror/pagos')) || {};
    const pagos = unicos.map((id) => todos[this.safeKey(id)]).filter(Boolean);
    if (pagos.length !== unicos.length) return { ok: false, message: 'Pago no encontrado.' };

    const usuario = String(pagos[0].usuario || '');
    if (pagos.some((p) => String(p.usuario || '') !== usuario)) {
      return { ok: false, message: 'Los pagos deben ser del mismo propietario.' };
    }

    const usuarios = (await this.firebase.liveVal<Record<string, any>>('mirror/usuarios')) || {};
    const u = usuarios[this.safeKey(usuario)] || {};
    const conjunto = String(u.conjunto || pagos[0].conjunto || '');

    // Orden cronológico por el mes/año del concepto (cae al orden de creación).
    const MESES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
    const clave = (p: any) => {
      const c = String(p.concepto || '').toLowerCase();
      const anio = Number((c.match(/\b(20\d{2})\b/) || [])[1] || 0);
      const mes = MESES.findIndex((m) => c.includes(m));
      return anio * 100 + (mes >= 0 ? mes : 0);
    };
    pagos.sort((a, b) => clave(a) - clave(b) || String(a.id).localeCompare(String(b.id)));

    const confirmados = pagos.every((p) => String(p.estado || '').toLowerCase() === 'confirmado');
    const fondos = Array.from(new Set(pagos.map((p) => String(p.tipoRecaudo || DEFAULT_FUND_NAME))));
    const fechas = pagos.map((p) => String(p.fecha || '').split('T')[0]).filter(Boolean).sort();
    const fecha = fechas[fechas.length - 1] || '';
    const ultimoId = String(pagos[pagos.length - 1].id || unicos[0]);

    let moneda = 'COP';
    try {
      const conjuntos = await this.firebase.liveValues<any>('mirror/conjuntos');
      const c = conjuntos.find((x) => String(x?.nombre || '').trim().toLowerCase() === conjunto.trim().toLowerCase());
      if (c?.moneda) moneda = String(c.moneda);
    } catch {
      /* COP por defecto */
    }

    const parcela = String(u.parcela || '').trim();
    // Pagado por un inquilino: se muestra en el recibo (todos los pagos del recibo).
    const pagadores = Array.from(new Set(pagos.map((p) => String(p?.pagadoPor?.nombre || '')).filter(Boolean)));
    const data: ReceiptData = {
      pagadoPor: pagadores.length ? `${pagadores.join(', ')} (inquilino)` : undefined,
      conjunto,
      propietario: String(u.nombre || usuario),
      unidad: parcela ? (/^\d+$/.test(parcela) ? `Unidad ${parcela}` : parcela) : undefined,
      fecha,
      estado: confirmados ? 'Confirmado' : 'Pendiente',
      moneda,
      tipoRecaudo: fondos.length === 1 ? fondos[0] : undefined,
      referencia: String(pagos[0].referencia || '') || undefined,
      // Número estable y único: fecha + últimos dígitos del id del pago.
      numeroRecibo: `REC-${fecha.replace(/-/g, '') || 'S-F'}-${ultimoId.replace(/\D/g, '').slice(-5) || ultimoId.slice(-5)}`,
      monto: pagos.reduce((s, p) => s + (Number(String(p.valor ?? 0).replace(/[^\d.-]/g, '')) || 0), 0),
      items: pagos.map((p) => ({ concepto: String(p.concepto || 'Pago'), monto: p.valor ?? 0 })),
    };
    return { ok: true, data, usuario, conjunto };
  }

  async createPayments(input: {
    usuario: string;
    montoPerMonth: string | number;
    meses?: string[];
    year: number;
    estado: string;
    referencia: string;
    conjunto?: string;
    conjuntoId?: string;
    // Concepto libre (p. ej. pago de una reserva). Si viene, se crea UN pago con
    // ese concepto y se ignora `meses`.
    concepto?: string;
    // Tipo de recaudo (fondo) al que se asigna el pago. Por defecto 'Administración'.
    tipoRecaudo?: string;
    // Meses de uno o varios años: [{ mes: 'Noviembre', anio: 2026 }, { mes: 'Enero', anio: 2027 }].
    // Si no viene, se usan `meses` + `year` (clientes anteriores).
    periodos?: Array<{ mes: string; anio: number }>;
    // Quién pagó cuando no es el titular de la cuenta (un inquilino).
    pagadoPor?: { usuario: string; nombre: string; rol: string } | null;
    // Quién lo registró en la app (para el detalle del pago).
    registradoPor?: { usuario: string; nombre?: string; rol?: string };
  }): Promise<{ success: boolean; ids: string[]; pagos: Pago[]; message?: string }> {
    const db = this.firebase.db();
    const hoy = hoyISO();
    const ids: string[] = [];
    const pagos: Pago[] = [];
    const updates: Record<string, any> = {};

    // Conceptos a crear: uno por mes (validados: seguidos, desde el más antiguo
    // pendiente, sin repetir, hasta dic. del año siguiente) o uno con el concepto libre.
    let conceptos: string[];
    if (input.concepto) {
      conceptos = [input.concepto];
    } else {
      const pedidos = input.periodos?.length
        ? input.periodos
        : (input.meses || []).map((mes) => ({ mes, anio: Number(input.year) }));
      const v = await this.validarPeriodos(input.usuario, pedidos, input.tipoRecaudo);
      if (!v.ok) return { success: false, ids: [], pagos: [], message: v.message };
      // El concepto lleva el nombre del fondo: «Administración Marzo 2026» o,
      // en un recaudo extra, «Fondo de reserva Marzo 2026».
      const fondoConcepto = String(input.tipoRecaudo || '').trim() || DEFAULT_FUND_NAME;
      conceptos = v.periodos.map((p) => `${fondoConcepto} ${p.mes} ${p.anio}`);
    }

    // Cada pago queda marcado con el conjunto donde se hizo (el del dueño si el
    // cliente no lo envía): forma parte de las finanzas de ese conjunto aunque
    // el propietario se mude después.
    const conjuntoPago = String(input.conjunto || (await this.usuarioDe(input.usuario).catch(() => undefined))?.conjunto || '');
    for (const concepto of conceptos) {
      const id = Date.now().toString() + Math.random().toString().slice(2, 5);
      const pago: any = {
        id,
        usuario: input.usuario,
        usuarioId: input.usuario,
        concepto,
        valor: String(input.montoPerMonth),
        fecha: hoy,
        estado: input.estado,
        referencia: input.referencia,
        conjunto: conjuntoPago,
        conjuntoId: input.conjuntoId || '',
        // Tipo de recaudo (fondo). Si no viene, 'Administración' por defecto.
        tipoRecaudo: input.tipoRecaudo || 'Administración',
        createdAt: new Date().toISOString(),
        // Marca de escritura por Firebase: la sync Sheets->RTDB no debe pisarlo.
        _fbWrite: true,
      };
      if (input.pagadoPor?.usuario) pago.pagadoPor = input.pagadoPor;
      if (input.registradoPor?.usuario) pago.registradoPor = { ...input.registradoPor, en: pago.createdAt };
      updates[`mirror/pagos/${this.safeKey(id)}`] = pago;
      ids.push(id);
      pagos.push(pago);
    }

    await db.ref().update(updates);

    // Pago de una cuota de acuerdo (referencia "ACUERDO:<id> | CUOTA:<n>"): la
    // cuota queda "en revisión" (pago pendiente) o pagada (registrado ya
    // confirmado por el admin). Así Pagos y Acuerdos nunca se contradicen.
    const vinculo = this.vinculoCuota(input.referencia);
    if (vinculo && ids.length) {
      const confirmado = String(input.estado).toLowerCase() === 'confirmado';
      await this.aplicarPagoACuota(vinculo.acuerdoId, vinculo.cuota, confirmado ? 'pagado' : 'en_revision', ids[0], hoy)
        .catch((e) => this.logger.warn(`No se pudo vincular el pago ${ids[0]} a la cuota: ${e?.message}`));
    }
    return { success: true, ids, pagos };
  }

  // ==================== Cobros extra (cuotas y aportes) ====================

  /**
   * Cobros extra de una unidad: los obligatorios con el estado de cada cuota y
   * los voluntarios abiertos con el avance del conjunto. Solo los visibles para
   * el propietario (el personal los ve todos con `incluirOcultos`).
   */
  async getCobrosExtra(usuario: string, opts: { incluirOcultos?: boolean } = {}) {
    const [pagosAll, usuarios] = await Promise.all([
      this.readCollection<Pago>('pagos'),
      this.readCollection<Usuario>('usuarios'),
    ]);
    const u: any = usuarios.find((x) => String(x.usuario).toLowerCase() === String(usuario).toLowerCase());
    const conjunto = String(u?.conjunto || '');
    const hoy = hoyISO();
    const anio = Number(hoy.slice(0, 4));
    let fondos: any[] = [];
    try { fondos = await this.funds.list(conjunto); } catch { fondos = []; }
    const pagosUnidad = this.pagosDeUsuario(pagosAll, usuario);
    const pagosConjunto = conjunto ? pagosAll.filter(pagosDelConjunto(usuarios, conjunto)) : [];
    // Gastos por fondo (para «último uso» de los voluntarios).
    let gastos: any[] = [];
    try {
      gastos = (await this.reports.list({ conjunto })).filter((r: any) => (r.tipo || r.dato_7) === 'Gasto');
    } catch { gastos = []; }
    const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();

    const obligatorios: any[] = [];
    const voluntarios: any[] = [];
    for (const f of fondos) {
      if (f.esDefault) continue;
      if (!opts.incluirOcultos && f.visibleParaPropietario === false) continue;
      if (!aplicaAUnidad(f, usuario, u?.tarifaId)) continue;
      const base = { id: f.id, fondo: f.nombre, modalidad: f.modalidad || 'libre', descripcion: f.descripcion || '', abierto: fondoAbierto(f, hoy), cajaPropia: !!f.cajaPropia };
      if (f.modalidad === 'obligatorio') {
        const cuotas = cuotasDeUnidad(f, pagosUnidad, hoy);
        if (!cuotas.length) continue;
        const r = resumenObligatorio(cuotas);
        // Un cobro cerrado y ya pagado no se muestra.
        if (!base.abierto && r.pagadas === r.total) continue;
        obligatorios.push({ ...base, valorTotal: Number(f.valorTotal) || 0, cuotas, ...r });
      } else {
        // Voluntario, o un fondo antiguo sin modalidad: aporte libre.
        if (!base.abierto) continue;
        const v = resumenVoluntario(f, pagosConjunto, usuario, anio);
        const ultimo = gastos
          .filter((g) => norm(g.fondo ?? g.dato_10) === norm(f.nombre))
          .sort((a, b) => String(b.fecha ?? b.dato_3).localeCompare(String(a.fecha ?? a.dato_3)))[0];
        voluntarios.push({
          ...base,
          montoSugerido: Number(f.montoSugerido) || 0,
          fechaCierre: f.fechaCierre || '',
          ...v,
          ultimoUso: ultimo
            ? { descripcion: String(ultimo.descripcion ?? ultimo.titulo ?? ''), monto: parseFloat(String(ultimo.ubicacion ?? ultimo.dato_8 ?? 0)) || 0, fecha: String(ultimo.fecha ?? ultimo.dato_3 ?? '') }
            : null,
        });
      }
    }
    // Mis aportes: lo que esta unidad ha pagado (confirmado) a cada tipo de
    // recaudo distinto a la administración, en el año y en total. Los fondos
    // ocultos no se muestran al propietario.
    const visibles = new Map<string, any>(fondos.filter((f) => !f.esDefault).map((f) => [norm(f.nombre), f]));
    const porFondo = new Map<string, { fondo: string; anio: number; total: number; pagos: number; ultimaFecha: string }>();
    for (const p of pagosUnidad) {
      const est = norm(p.estado);
      if (est !== 'confirmado' && est !== 'parcial') continue;
      const nombre = fondoDelPago(p);
      const f = visibles.get(norm(nombre));
      if (!f) continue; // Administración o fondo que ya no existe
      if (!opts.incluirOcultos && f.visibleParaPropietario === false) continue;
      const v = parseFloat(String(p.valor)) || 0;
      const fecha = String(p.fecha || (p as any).createdAt || '').slice(0, 10);
      const prev = porFondo.get(f.nombre) || { fondo: f.nombre, anio: 0, total: 0, pagos: 0, ultimaFecha: '' };
      prev.total += v;
      prev.pagos += 1;
      if (fecha.startsWith(String(anio))) prev.anio += v;
      if (fecha > prev.ultimaFecha) prev.ultimaFecha = fecha;
      porFondo.set(f.nombre, prev);
    }
    const misAportes = Array.from(porFondo.values()).sort((a, b) => b.total - a.total);

    return { usuario, conjunto, hoy, obligatorios, voluntarios, misAportes };
  }

  /**
   * Inicio y Pagos del administrador: un resumen por tipo de recaudo activo
   * (avance, unidades que pagaron, recaudado) y, para los obligatorios, la
   * matriz unidad × cuota y los deudores de cuotas vencidas.
   */
  /**
   * Aportes de cada propietario a un tipo de recaudo (para exportar desde
   * "Ver detalle"): fila por propietario + listado de pagos del recaudo.
   */
  async aportesDeRecaudo(conjunto: string, fondoNombre: string, isSuperAdmin = false, mes?: string) {
    const filtroMes = esMes(mes) ? mes : '';
    const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
    const { pagos: pagosAll, usuarios } = await this.datosDelAlcance(conjunto, isSuperAdmin);
    let fondos: any[] = [];
    try { fondos = await this.funds.list(conjunto); } catch { fondos = []; }
    const f = fondos.find((x) => norm(x.nombre) === norm(fondoNombre));
    if (!f) return null;
    const hoy = hoyISO();
    const pagosConjunto = !isSuperAdmin && conjunto ? pagosAll.filter(pagosDelConjunto(usuarios, conjunto)) : pagosAll;
    const delFondoTodo = pagosConjunto.filter((p) => norm(fondoDelPago(p)) === norm(f.nombre));
    // Por mes: solo los pagos hechos en ese mes (por fecha del pago).
    const delFondo = filtroMes ? pagosDelMes(delFondoTodo, filtroMes) : delFondoTodo;
    const ref = (u: any): UnidadRef => ({
      usuario: String(u.usuario), nombre: String(u.nombre || u.usuario), unidad: String(u.parcela || ''), telefono: String(u.phone || ''), tarifaId: u.tarifaId,
    });
    const props = usuarios
      .filter((u: any) => norm(u.rol) === 'propietario' && (!conjunto || u.conjunto === conjunto))
      .filter((u: any) => f.modalidad !== 'obligatorio' || aplicaAUnidad(f, u.usuario, u.tarifaId))
      .map(ref);
    const porUsuario = new Map(usuarios.map((u: any) => [norm(u.usuario), ref(u)]));
    let filasCuotas: any[] | undefined;
    let esperado = 0;
    if (f.modalidad === 'obligatorio' && !filtroMes) {
      const r: any = resumenObligatorioConjunto(f, props, (usr) => this.pagosDeUsuario(pagosConjunto, usr), hoy);
      filasCuotas = r.filas;
      esperado = Number(r.esperado) || 0;
    }
    const dinero = (v: number) => '$' + String(Math.round(Number(v) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    const plan: any[] = Array.isArray(f.cuotas) ? f.cuotas : [];
    const porUnidad = plan.reduce((s2, c) => s2 + (Number(c?.valor) || 0), 0);
    const sugerido = Number(f.montoSugerido) || 0;
    const descripcion =
      f.modalidad === 'obligatorio'
        ? `Obligatorio · ${plan.length} ${plan.length === 1 ? 'cuota' : 'cuotas'} · ${dinero(porUnidad)} por unidad`
        : f.modalidad === 'voluntario'
          ? `Voluntario${sugerido ? ` · aporte sugerido ${dinero(sugerido)} por unidad` : ''}`
          : `Aporte libre${sugerido ? ` · sugerido ${dinero(sugerido)}` : ''}`;
    const meta = filtroMes
      ? metaDelMes(f, filtroMes, props.length)
      : f.modalidad === 'obligatorio' ? esperado : Number(f.metaAnual) || Number(f.metaMensual) || 0;
    const filas = aportesPorPropietario(props, delFondo, { filasCuotas, nombreDe: (u) => porUsuario.get(norm(u)) });
    const pagos = delFondo
      .map((p: any) => {
        const u = porUsuario.get(norm(p.usuario));
        return {
          fecha: String(p.fecha || '').slice(0, 10),
          propietario: u?.nombre || String(p.usuario || ''),
          unidad: u?.unidad || '',
          concepto: String(p.concepto || ''),
          estado: String(p.estado || ''),
          valor: parseFloat(String(p.valor)) || 0,
        };
      })
      .sort((a, b) => b.fecha.localeCompare(a.fecha));
    return { fondo: String(f.nombre), modalidad: String(f.modalidad || 'libre'), meta, descripcion, hoy, filas, pagos, mes: filtroMes, periodo: filtroMes ? nombreMes(filtroMes) : '' };
  }

  async getRecaudosResumen(conjunto: string, isSuperAdmin = false) {
    const { pagos: pagosAll, usuarios } = await this.datosDelAlcance(conjunto, isSuperAdmin);
    const hoy = hoyISO();
    const mes = hoy.slice(0, 7);
    let fondos: any[] = [];
    try { fondos = await this.funds.list(conjunto); } catch { fondos = []; }
    const pagosConjunto = !isSuperAdmin && conjunto ? pagosAll.filter(pagosDelConjunto(usuarios, conjunto)) : pagosAll;
    const props: any[] = usuarios.filter((u: any) => String(u.rol || '').toLowerCase() === 'propietario' && (!conjunto || u.conjunto === conjunto));
    const ref = (u: any): UnidadRef => ({
      usuario: String(u.usuario), nombre: String(u.nombre || u.usuario), unidad: String(u.parcela || ''), telefono: String(u.phone || ''), tarifaId: u.tarifaId,
    });
    const norm = (v: unknown) => String(v ?? '').trim().toLowerCase();
    const confirmado = (p: any) => ['confirmado', 'parcial'].includes(norm(p.estado));

    const out: any[] = [];
    for (const f of fondos) {
      if (f.esDefault) continue;
      const base = {
        id: f.id, fondo: f.nombre, modalidad: f.modalidad || 'libre', estado: f.estado || 'activo',
        visible: f.visibleParaPropietario !== false, cajaPropia: !!f.cajaPropia, usoRestringido: !!f.usoRestringido,
        descripcion: f.descripcion || '', meta: Number(f.metaMensual) || 0,
      };
      const delFondo = pagosConjunto.filter((p) => norm(fondoDelPago(p)) === norm(f.nombre));
      if (f.modalidad === 'obligatorio') {
        const unidades = props.filter((u) => aplicaAUnidad(f, u.usuario, u.tarifaId)).map(ref);
        const r = resumenObligatorioConjunto(f, unidades, (usr) => this.pagosDeUsuario(pagosConjunto, usr), hoy);
        out.push({ ...base, ...r, abierto: fondoAbierto(f, hoy) });
      } else {
        const confirmados = delFondo.filter(confirmado);
        const recaudado = confirmados.reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0);
        const delMes = confirmados.filter((p) => String(p.fecha || '').startsWith(mes));
        out.push({
          ...base,
          abierto: fondoAbierto(f, hoy),
          recaudado,
          pct: base.meta > 0 ? Math.min(100, Math.round((recaudado / base.meta) * 100)) : null,
          aportesMes: delMes.length,
          recaudadoMes: delMes.reduce((s, p) => s + (parseFloat(String(p.valor)) || 0), 0),
          aportantes: new Set(confirmados.map((p) => norm(p.usuario))).size,
        });
      }
    }
    // Deudores de cobros extra: una fila por unidad con todas sus cuotas vencidas.
    const deudores = new Map<string, any>();
    for (const f of out.filter((x) => x.modalidad === 'obligatorio')) {
      for (const d of f.deudores || []) {
        const prev = deudores.get(d.usuario) || { usuario: d.usuario, nombre: d.nombre, unidad: d.unidad, telefono: d.telefono, detalle: [] as string[], monto: 0 };
        const vencidas = d.cuotas.filter((c: any) => c.estado === 'vencida').map((c: any) => c.n);
        prev.detalle.push(`${f.fondo} · ${vencidas.length === 1 ? `cuota ${vencidas[0]}` : `cuotas ${vencidas.join(', ')}`}`);
        prev.monto += d.deudaVencida;
        deudores.set(d.usuario, prev);
      }
    }
    return {
      hoy,
      fondos: out,
      deudoresExtra: Array.from(deudores.values()).map((d) => ({ ...d, detalle: d.detalle.join(' · ') })).sort((a, b) => b.monto - a.monto),
    };
  }

  /**
   * Un solo pago del propietario con varias líneas: meses de administración
   * (opcionales) + cuotas de cobros obligatorios + aportes voluntarios. Se crea
   * un registro por línea con la MISMA referencia (un solo comprobante), así
   * cada línea entra a su caja y se confirma o rechaza por separado.
   */
  async crearPagoCompuesto(input: {
    usuario: string;
    estado: string;
    referencia: string;
    conjunto?: string;
    conjuntoId?: string;
    pagadoPor?: { usuario: string; nombre: string; rol: string } | null;
    esPersonal: boolean;
    admin?: { periodos: Array<{ mes: string; anio: number }>; montoPerMonth: string | number } | null;
    extras: LineaExtra[];
    registradoPor?: { usuario: string; nombre?: string; rol?: string };
  }): Promise<{ success: boolean; ids: string[]; pagos: Pago[]; message?: string }> {
    const extras = Array.isArray(input.extras) ? input.extras : [];
    const tieneAdmin = !!input.admin?.periodos?.length;
    if (!tieneAdmin && !extras.length) return { success: false, ids: [], pagos: [], message: 'Elige al menos un mes o un cobro.' };

    // 1) Valida TODAS las líneas extra antes de escribir nada.
    const [pagosAll, usuarios] = await Promise.all([
      this.readCollection<Pago>('pagos'),
      this.readCollection<Usuario>('usuarios'),
    ]);
    const u: any = usuarios.find((x) => String(x.usuario).toLowerCase() === String(input.usuario).toLowerCase());
    const conjunto = String(input.conjunto || u?.conjunto || '');
    let fondos: any[] = [];
    try { fondos = await this.funds.list(conjunto); } catch { fondos = []; }
    const hoy = hoyISO();
    const pagosUnidad = this.pagosDeUsuario(pagosAll, input.usuario);
    const vistos = new Set<string>();
    const lineas: Array<{ fondo: string; concepto: string; valor: number; cobro: string; cuotaN?: number }> = [];
    for (const l of extras) {
      const f = fondos.find((x) => String(x.nombre).trim().toLowerCase() === String(l?.fondo || '').trim().toLowerCase());
      const v = validarLineaExtra(l, f, {
        usuario: input.usuario,
        tarifaId: u?.tarifaId,
        pagosUnidad,
        hoy,
        esPersonal: input.esPersonal,
        aplica: (fx) => aplicaAUnidad(fx, input.usuario, u?.tarifaId),
      });
      if (!v.ok) return { success: false, ids: [], pagos: [], message: v.message };
      const clave = `${f.nombre}|${v.cuotaN ?? 'aporte'}`;
      if (vistos.has(clave)) continue;
      vistos.add(clave);
      lineas.push({ fondo: f.nombre, concepto: v.concepto, valor: v.valor, cobro: v.cobro, cuotaN: v.cuotaN });
    }

    // 2) Administración (valida y crea sus meses como siempre).
    const ids: string[] = [];
    const pagos: Pago[] = [];
    if (tieneAdmin) {
      const r = await this.createPayments({
        usuario: input.usuario,
        montoPerMonth: input.admin!.montoPerMonth,
        periodos: input.admin!.periodos,
        year: input.admin!.periodos[0].anio,
        estado: input.estado,
        referencia: input.referencia,
        conjunto: input.conjunto,
        conjuntoId: input.conjuntoId,
        tipoRecaudo: DEFAULT_FUND_NAME,
        pagadoPor: input.pagadoPor,
        registradoPor: input.registradoPor,
      });
      if (!r.success) return r;
      ids.push(...r.ids);
      pagos.push(...r.pagos);
    }

    // 3) Una línea por cuota o aporte, con la misma referencia.
    const updates: Record<string, any> = {};
    for (const l of lineas) {
      const id = Date.now().toString() + Math.random().toString().slice(2, 6);
      const pago: any = {
        id,
        usuario: input.usuario,
        usuarioId: input.usuario,
        concepto: l.concepto,
        valor: String(l.valor),
        fecha: hoy,
        estado: input.estado,
        referencia: input.referencia,
        conjunto: input.conjunto || conjunto,
        conjuntoId: input.conjuntoId || '',
        tipoRecaudo: l.fondo,
        cobro: l.cobro,
        createdAt: new Date().toISOString(),
        _fbWrite: true,
      };
      if (l.cuotaN) pago.cuotaN = l.cuotaN;
      if (input.pagadoPor?.usuario) pago.pagadoPor = input.pagadoPor;
      if (input.registradoPor?.usuario) pago.registradoPor = { ...input.registradoPor, en: pago.createdAt };
      updates[`mirror/pagos/${this.safeKey(id)}`] = pago;
      ids.push(id);
      pagos.push(pago);
    }
    if (Object.keys(updates).length) await this.firebase.db().ref().update(updates);
    return { success: true, ids, pagos };
  }

  /** Extrae "ACUERDO:<id> | CUOTA:<n>" de la referencia de un pago. */
  private vinculoCuota(referencia: string): { acuerdoId: string; cuota: number } | null {
    const ref = String(referencia || '');
    const a = ref.match(/ACUERDO:\s*([^\s|]+)/);
    const c = ref.match(/CUOTA:\s*(\d+)/);
    if (!a || !c) return null;
    const cuota = Number(c[1]);
    return cuota > 0 ? { acuerdoId: a[1].trim(), cuota } : null;
  }

  /**
   * Actualiza la cuota N de un acuerdo según el estado de su pago:
   *   - 'en_revision': el propietario reportó el pago (pendiente en Pagos).
   *   - 'pagado': pago confirmado. Recalcula el saldo y liquida el acuerdo si
   *     era la última cuota.
   *   - 'pendiente': pago rechazado, la cuota vuelve a estar por pagar.
   */
  async aplicarPagoACuota(
    acuerdoId: string,
    n: number,
    estado: 'en_revision' | 'pagado' | 'pendiente' | 'parcial',
    pagoId: string,
    fecha: string,
    abonado = 0,
  ): Promise<string> {
    const aRef = this.firebase.db().ref(`mirror/acuerdos/${this.safeKey(acuerdoId)}`);
    const snap = await aRef.get();
    if (!snap.exists()) return ` (No se encontró el acuerdo ${acuerdoId}.)`;
    const acuerdo = snap.val() || {};
    const cuotas: any[] = Array.isArray(acuerdo.cuotas) ? acuerdo.cuotas.map((c: any) => ({ ...c })) : [];
    let idx = cuotas.findIndex((c) => Number(c?.n) === n);
    if (idx < 0 && n - 1 < cuotas.length) idx = n - 1;
    if (idx < 0) return ` (El acuerdo no tiene la cuota ${n}.)`;
    const c = cuotas[idx];
    // Un rechazo no deshace una cuota ya pagada con OTRO pago.
    if (estado === 'pendiente' && c.estado === 'pagado' && c.pagoId && c.pagoId !== pagoId) return '';
    if (estado === 'pagado') cuotas[idx] = { ...c, estado: 'pagado', pagoId, fechaPago: fecha };
    else if (estado === 'en_revision') cuotas[idx] = { ...c, estado: 'en_revision', pagoId, fechaPago: null };
    else if (estado === 'parcial') cuotas[idx] = { ...c, estado: 'parcial', pagoId, fechaPago: null, abonado };
    else cuotas[idx] = { ...c, estado: 'pendiente', pagoId: null, fechaPago: null, abonado: 0 };
    if (estado === 'pagado' || estado === 'pendiente') delete cuotas[idx].abonado;
    // Saldo: lo que falta de cada cuota no pagada (descontando lo abonado en parciales).
    const saldoPendiente = cuotas
      .filter((q) => q.estado !== 'pagado')
      .reduce((t, q) => t + Math.max(0, (Number(q.monto) || 0) - (q.estado === 'parcial' ? Number(q.abonado) || 0 : 0)), 0);
    const liquidado = cuotas.length > 0 && cuotas.every((q) => q.estado === 'pagado');
    const patch: Record<string, any> = { cuotas, saldoPendiente, _fbWrite: true };
    if (liquidado) patch.estado = 'liquidado';
    else if (acuerdo.estado === 'liquidado') patch.estado = 'activo';
    await aRef.update(patch);
    if (estado === 'pagado') return liquidado ? ` Cuota ${n} pagada: acuerdo liquidado.` : ` Cuota ${n} del acuerdo pagada.`;
    if (estado === 'pendiente') return ` Cuota ${n} del acuerdo vuelve a pendiente.`;
    if (estado === 'parcial') return ` Cuota ${n}: pago parcial.`;
    return '';
  }

  // ==================== Acuerdos: cobertura de meses ====================
  //
  // Un acuerdo puede incluir meses adeudados (mesesCubiertos). Al acogerse el
  // propietario, esos meses quedan "al día": se crea por cada uno un pago
  // Confirmado de $0 con concepto "Administración <Mes> <Año>" (el estado de
  // cada mes se calcula así en toda la app). El dinero real entra con el abono
  // y las cuotas del acuerdo, así que las finanzas no se cuentan dos veces.

  /** Normaliza mesesCubiertos [{ mes, anio, monto }] ordenados del más antiguo. */
  private mesesDelAcuerdo(acuerdo: any): Array<{ mes: string; anio: number; monto: number; idx: number }> {
    const lista: any[] = Array.isArray(acuerdo?.mesesCubiertos) ? acuerdo.mesesCubiertos : [];
    return lista
      .map((m) => {
        const mi = this.mesIndex(m?.mes);
        const anio = Number(m?.anio);
        return mi < 0 || !anio ? null : { mes: PaymentsService.MESES_ES[mi], anio, monto: Number(m?.monto) || 0, idx: this.idxDe(anio, mi) };
      })
      .filter((m): m is { mes: string; anio: number; monto: number; idx: number } => !!m)
      .sort((a, b) => a.idx - b.idx);
  }

  /** Deja "al día" los meses del acuerdo (idempotente: no duplica ni pisa pagos). */
  async cubrirMesesAcuerdo(acuerdoId: string): Promise<{ meses: string[]; ids: string[] }> {
    const db = this.firebase.db();
    const aRef = db.ref(`mirror/acuerdos/${this.safeKey(acuerdoId)}`);
    const snap = await aRef.get();
    if (!snap.exists()) return { meses: [], ids: [] };
    const acuerdo = snap.val() || {};
    const usuario = String(acuerdo.usuario || '');
    const meses = this.mesesDelAcuerdo(acuerdo);
    if (!usuario || !meses.length) return { meses: [], ids: [] };
    const ya: string[] = Array.isArray(acuerdo.coberturaPagoIds) ? acuerdo.coberturaPagoIds : [];
    const cob = await this.coberturaDe(usuario);
    const hoy = hoyISO();
    const updates: Record<string, any> = {};
    const ids: string[] = [];
    const cubiertos: string[] = [];
    for (const m of meses) {
      cubiertos.push(`${m.mes} ${m.anio}`);
      if (cob.get(m.idx) === 'pagado') continue; // ya pagado (o cubierto antes)
      const id = Date.now().toString() + Math.random().toString().slice(2, 7);
      updates[`mirror/pagos/${this.safeKey(id)}`] = {
        id,
        usuario,
        usuarioId: usuario,
        concepto: `Administración ${m.mes} ${m.anio}`,
        valor: '0',
        fecha: hoy,
        estado: 'Confirmado',
        referencia: `Cubierto por acuerdo de pago | ACUERDO:${acuerdoId} | CUBIERTO`,
        conjunto: String(acuerdo.conjunto || ''),
        conjuntoId: '',
        tipoRecaudo: 'Administración',
        cubiertoPorAcuerdo: acuerdoId,
        createdAt: new Date().toISOString(),
        _fbWrite: true,
      };
      ids.push(id);
    }
    updates[`mirror/acuerdos/${this.safeKey(acuerdoId)}/coberturaPagoIds`] = [...ya, ...ids];
    updates[`mirror/acuerdos/${this.safeKey(acuerdoId)}/coberturaAplicada`] = true;
    updates[`mirror/acuerdos/${this.safeKey(acuerdoId)}/_fbWrite`] = true;
    await db.ref().update(updates);
    return { meses: cubiertos, ids };
  }

  /**
   * Quita la cobertura de meses de un acuerdo. Conserva los meses más antiguos
   * que alcanza a cubrir `montoPagado` (lo que el propietario sí pagó); los
   * demás vuelven a quedar en mora. Devuelve los meses que se revirtieron.
   */
  async revertirCoberturaAcuerdo(acuerdoId: string, montoPagado = 0): Promise<{ revertidos: string[]; conservados: string[] }> {
    const db = this.firebase.db();
    const aRef = db.ref(`mirror/acuerdos/${this.safeKey(acuerdoId)}`);
    const snap = await aRef.get();
    if (!snap.exists()) return { revertidos: [], conservados: [] };
    const acuerdo = snap.val() || {};
    const meses = this.mesesDelAcuerdo(acuerdo);
    const ids: string[] = Array.isArray(acuerdo.coberturaPagoIds) ? acuerdo.coberturaPagoIds : [];
    const pagos = await this.readCollection<Pago>('pagos');
    const porId = new Map(pagos.map((p) => [String(p.id), p]));
    // Meses que se conservan: los más antiguos cuyo valor acumulado cabe en lo pagado.
    let disponible = Math.max(0, Number(montoPagado) || 0);
    const conservar = new Set<string>();
    for (const m of meses) {
      const valor = m.monto || 0;
      if (valor > 0 && disponible >= valor) {
        disponible -= valor;
        conservar.add(`${m.mes} ${m.anio}`.toLowerCase());
      } else {
        break;
      }
    }
    const updates: Record<string, any> = {};
    const quedan: string[] = [];
    const revertidos: string[] = [];
    const conservados: string[] = [];
    for (const id of ids) {
      const p = porId.get(String(id));
      if (!p) continue;
      const mes = String(p.concepto || '').replace(/^Administración\s+/i, '');
      if (conservar.has(mes.toLowerCase())) {
        quedan.push(id);
        conservados.push(mes);
      } else {
        updates[`mirror/pagos/${this.safeKey(id)}`] = null;
        revertidos.push(mes);
      }
    }
    updates[`mirror/acuerdos/${this.safeKey(acuerdoId)}/coberturaPagoIds`] = quedan;
    updates[`mirror/acuerdos/${this.safeKey(acuerdoId)}/coberturaAplicada`] = quedan.length > 0;
    await db.ref().update(updates);
    return { revertidos, conservados };
  }

  /** Lo que el propietario ya pagó de un acuerdo (abono aceptado + cuotas pagadas). */
  private pagadoDelAcuerdo(acuerdo: any): number {
    const abono = acuerdo?.abonoInicialEstado === 'aceptado' ? Number(acuerdo.abonoInicialMonto) || 0 : 0;
    const cuotas: any[] = Array.isArray(acuerdo?.cuotas) ? acuerdo.cuotas : [];
    return abono + cuotas.filter((c) => c?.estado === 'pagado').reduce((t, c) => t + (Number(c.monto) || 0), 0);
  }

  /**
   * El propietario se acoge a un acuerdo: si hay abono crea su pago Pendiente
   * (comprobante obligatorio), deja el acuerdo activo y cubre sus meses (CA 1).
   */
  async acogerseAcuerdo(input: {
    acuerdoId: string;
    usuario: string;
    comprobanteUrl?: string;
    /** Acuerdos que se firman en la app: trazos de la firma y aceptación expresa. */
    firmaTrazos?: any;
    acepto?: boolean;
    ip?: string;
    dispositivo?: string;
  }): Promise<{
    success: boolean; message?: string; pagoId?: string; mesesCubiertos?: string[];
  }> {
    const db = this.firebase.db();
    const aRef = db.ref(`mirror/acuerdos/${this.safeKey(input.acuerdoId)}`);
    const snap = await aRef.get();
    if (!snap.exists()) return { success: false, message: 'El acuerdo no existe.' };
    const acuerdo = snap.val() || {};
    if (String(acuerdo.usuario || '').toLowerCase() !== String(input.usuario || '').toLowerCase()) {
      return { success: false, message: 'Este acuerdo no es tuyo.' };
    }
    if (['incumplido', 'anulado', 'liquidado'].includes(String(acuerdo.estado))) {
      return { success: false, message: 'Este acuerdo ya no está disponible.' };
    }
    if (['en_revision', 'aceptado'].includes(String(acuerdo.abonoInicialEstado))) {
      return { success: false, message: 'Ya te acogiste a este acuerdo.' };
    }
    // Firma del propietario (antes de registrar nada): sin firma no se acoge.
    let firmaPropietario: Record<string, any> | null = null;
    if (acuerdo.requiereFirma === true) {
      if (input.acepto !== true) return { success: false, message: 'Marca que leíste y aceptas las condiciones del acuerdo.' };
      const v = validarTrazos(input.firmaTrazos);
      if (!v.ok) return { success: false, message: v.error };
      firmaPropietario = {
        imagen: await pngFirma(v.firma),
        usuario: String(acuerdo.usuario || input.usuario),
        fecha: new Date().toISOString(),
        acepto: true,
        ip: String(input.ip || '').slice(0, 60),
        dispositivo: String(input.dispositivo || '').slice(0, 200),
      };
    }
    const abono = Number(acuerdo.abonoInicialMonto) || 0;
    let pagoId: string | undefined;
    if (abono > 0) {
      if (!input.comprobanteUrl) return { success: false, message: 'Adjunta el comprobante del abono inicial.' };
      const r = await this.createPayments({
        usuario: acuerdo.usuario,
        montoPerMonth: abono,
        year: new Date().getFullYear(),
        estado: 'Pendiente',
        referencia: `IMG:${input.comprobanteUrl} | Abono inicial | ACUERDO:${input.acuerdoId}`,
        conjunto: acuerdo.conjunto,
        concepto: 'Abono inicial acuerdo de pago',
        tipoRecaudo: 'Administración',
      });
      if (!r.success) return { success: false, message: r.message || 'No se pudo registrar el abono.' };
      pagoId = r.ids[0];
    }
    await aRef.update({
      estado: 'activo',
      abonoInicialEstado: abono > 0 ? 'en_revision' : 'aceptado',
      fechaAceptacion: new Date().toISOString(),
      ...(firmaPropietario ? { firmaPropietario } : {}),
      _fbWrite: true,
    });
    const cob = await this.cubrirMesesAcuerdo(input.acuerdoId);
    return { success: true, pagoId, mesesCubiertos: cob.meses };
  }

  /**
   * Finaliza un acuerdo por incumplimiento (CA 2): queda "incumplido", se pierde
   * la condonación condicionada y los meses no cubiertos por lo pagado vuelven a mora.
   */
  async incumplirAcuerdo(input: { acuerdoId: string; motivo?: string; usuarioAdmin?: string }): Promise<{
    success: boolean; message?: string; revertidos?: string[]; conservados?: string[];
  }> {
    const db = this.firebase.db();
    const aRef = db.ref(`mirror/acuerdos/${this.safeKey(input.acuerdoId)}`);
    const snap = await aRef.get();
    if (!snap.exists()) return { success: false, message: 'El acuerdo no existe.' };
    const acuerdo = snap.val() || {};
    if (['incumplido', 'anulado', 'liquidado'].includes(String(acuerdo.estado))) {
      return { success: false, message: 'El acuerdo ya está finalizado.' };
    }
    const rev = await this.revertirCoberturaAcuerdo(input.acuerdoId, this.pagadoDelAcuerdo(acuerdo));
    await aRef.update({
      estado: 'incumplido',
      motivoIncumplimiento: String(input.motivo || '').slice(0, 300),
      fechaIncumplimiento: new Date().toISOString(),
      condonacionRevocada: !!acuerdo.condonacionMora && acuerdo.condonacionCondicionada !== false,
      ultimoUsuario: String(input.usuarioAdmin || ''),
      _fbWrite: true,
    });
    return { success: true, ...rev };
  }

  // ==================== Beneficios: meses cubiertos (CA 5) ====================

  /**
   * Al aprobar el pago de un beneficio "plan_meses", el monto se reparte en N
   * pagos mensuales Confirmados desde el primer mes sin pagar (el siguiente al
   * último pagado). El pago original pasa a ser el primero de esos meses.
   */
  async aplicarBeneficioMeses(pagoId: string, beneficio: any): Promise<string[]> {
    const db = this.firebase.db();
    const pRef = db.ref(`mirror/pagos/${this.safeKey(pagoId)}`);
    const snap = await pRef.get();
    if (!snap.exists()) return [];
    const pago = snap.val() || {};
    if (pago.beneficioAplicado) return Array.isArray(pago.mesesBeneficio) ? pago.mesesBeneficio : [];
    const n = Math.max(1, Math.min(36, Math.floor(Number(beneficio?.mesesCubiertos) || 0)));
    const usuario = String(pago.usuario || '');
    const payable = await this.getPayableMonths(usuario);
    const inicio = payable.primeroPagable ? this.idxDe(payable.primeroPagable.anio, this.mesIndex(payable.primeroPagable.mes)) : null;
    const libres = payable.meses.filter((m) => inicio !== null && m.idx >= inicio && (m.estado === 'pendiente' || m.estado === 'disponible'));
    // Si el rango del selector se queda corto, se continúa mes a mes.
    const elegidos: Array<{ mes: string; anio: number }> = libres.slice(0, n).map((m) => ({ mes: m.mes, anio: m.anio }));
    let sig = elegidos.length ? this.idxDe(elegidos[elegidos.length - 1].anio, this.mesIndex(elegidos[elegidos.length - 1].mes)) + 1 : (inicio ?? this.idxDe(new Date().getFullYear(), new Date().getMonth()));
    while (elegidos.length < n) {
      elegidos.push({ mes: PaymentsService.MESES_ES[sig % 12], anio: Math.floor(sig / 12) });
      sig++;
    }
    const total = Number(String(pago.valor ?? 0).replace(/[^\d.]/g, '')) || 0;
    const parte = Math.floor(total / n);
    const updates: Record<string, any> = {};
    const nombres = elegidos.map((m) => `${m.mes} ${m.anio}`);
    elegidos.forEach((m, i) => {
      const valor = i === n - 1 ? total - parte * (n - 1) : parte;
      const concepto = `Administración ${m.mes} ${m.anio}`;
      if (i === 0) {
        updates[`mirror/pagos/${this.safeKey(pagoId)}/concepto`] = concepto;
        updates[`mirror/pagos/${this.safeKey(pagoId)}/valor`] = String(valor);
        updates[`mirror/pagos/${this.safeKey(pagoId)}/beneficioAplicado`] = true;
        updates[`mirror/pagos/${this.safeKey(pagoId)}/mesesBeneficio`] = nombres;
        updates[`mirror/pagos/${this.safeKey(pagoId)}/_fbWrite`] = true;
      } else {
        const id = `${pagoId}-b${i}`;
        updates[`mirror/pagos/${this.safeKey(id)}`] = {
          ...pago,
          id,
          concepto,
          valor: String(valor),
          estado: 'Confirmado',
          beneficioAplicado: true,
          beneficioDe: pagoId,
          createdAt: new Date().toISOString(),
          _fbWrite: true,
        };
      }
    });
    await db.ref().update(updates);
    return nombres;
  }

  /** Actualiza un pago existente (merge de campos) en mirror/pagos. */
  async updatePayment(id: string, changes: Partial<Pago>): Promise<{ success: boolean; message?: string }> {
    if (!id) return { success: false, message: 'ID de pago requerido' };
    const db = this.firebase.db();
    const ref = db.ref(`mirror/pagos/${this.safeKey(id)}`);
    const snap = await ref.get();
    if (!snap.exists()) return { success: false, message: 'El pago no existe.' };
    const patch: Record<string, any> = { _fbWrite: true };
    ['usuario', 'concepto', 'valor', 'fecha', 'estado', 'referencia', 'tipoRecaudo'].forEach((f) => {
      if ((changes as any)[f] !== undefined) patch[f] = String((changes as any)[f]);
    });
    await ref.update(patch);
    return { success: true };
  }

  /**
   * Mueve un pago a otro mes (corrige un pago registrado en el mes equivocado):
   * reescribe el mes y el año del concepto, sin tocar monto, estado ni
   * comprobante, y deja el cambio en `historial`. No mueve si otro pago (no
   * rechazado) del mismo usuario y tipo de recaudo ya ocupa ese mes.
   */
  async moverPagoMes(
    id: string,
    mes: number,
    anio: number,
    por: { usuario: string; rol: string },
  ): Promise<{ success: boolean; message?: string; pago?: any; desde?: string; hacia?: string }> {
    if (!id) return { success: false, message: 'ID de pago requerido' };
    const ref = this.firebase.db().ref(`mirror/pagos/${this.safeKey(id)}`);
    const snap = await ref.get();
    if (!snap.exists()) return { success: false, message: 'El pago no existe.' };
    const pago = { ...(snap.val() || {}), id } as any;
    const actual = mesAnioDeConcepto(String(pago.concepto || ''));
    if (!actual) return { success: false, message: 'El concepto de este pago no tiene mes y año: corrígelo desde Editar.' };
    if (actual.mes === mes && actual.anio === anio) return { success: false, message: 'El pago ya está en ese mes.' };
    const concepto = moverConcepto(String(pago.concepto || ''), mes, anio);
    if (!concepto) return { success: false, message: 'No se pudo cambiar el mes del concepto.' };

    const todos = (await this.firebase.liveValues<any>('mirror/pagos').catch(() => [] as any[])) || [];
    const ocupa = pagoQueOcupa(todos.map((p: any) => ({ ...p, id: String(p?.id ?? '') })), pago, mes, anio);
    const hacia = etiquetaMes({ mes, anio });
    if (ocupa) {
      const fondo = String(pago.tipoRecaudo || 'Administración');
      return { success: false, message: `${hacia} ya tiene un pago de ${fondo} (${String(ocupa.estado || 'registrado').toLowerCase()}).` };
    }

    const desde = etiquetaMes(actual);
    const mov: MovimientoHistorial = {
      ts: new Date().toISOString(),
      accion: 'mover',
      desde,
      hacia,
      por: String(por.usuario || ''),
      rol: String(por.rol || ''),
    };
    const historial = Array.isArray(pago.historial) ? [...pago.historial, mov] : [mov];
    await ref.update({ concepto, historial: historial.slice(-50), _fbWrite: true });
    return { success: true, pago: { id, concepto, historial }, desde, hacia };
  }

  /** Elimina un pago de mirror/pagos. */
  async deletePayment(id: string): Promise<{ success: boolean; message?: string }> {
    if (!id) return { success: false, message: 'ID de pago requerido' };
    await this.firebase.db().ref(`mirror/pagos/${this.safeKey(id)}`).remove();
    return { success: true };
  }

  /**
   * Marca (o desmarca) un pago como "duplicado validado": el admin revisó el
   * duplicado y lo considera legítimo, por lo que no debe volver a aparecer en
   * el reporte de duplicados. Guarda la marca en el propio pago (dupOk).
   */
  async setDuplicateOk(id: string, ok = true): Promise<{ success: boolean; message?: string }> {
    if (!id) return { success: false, message: 'ID de pago requerido' };
    const ref = this.firebase.db().ref(`mirror/pagos/${this.safeKey(id)}`);
    const snap = await ref.get();
    if (!snap.exists()) return { success: false, message: 'El pago no existe.' };
    await ref.update({ dupOk: ok, _fbWrite: true });
    return { success: true };
  }

  // ==================== Rechazos, pagos parciales y alertas ====================

  /** Propietarios con comprobantes rechazados por falsos: usuario -> cantidad. */
  private async alertasComprobantes(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    try {
      const snap = await this.firebase.db().ref('mirror/alertas_pagos').get();
      for (const a of Object.values<any>(snap.exists() ? snap.val() || {} : {})) {
        if (a?.usuario) out.set(String(a.usuario).toLowerCase(), Number(a.rechazosFalsos) || 0);
      }
    } catch {
      /* sin alertas */
    }
    return out;
  }

  /** Suma un comprobante falso/alterado al historial del propietario. */
  private async registrarComprobanteFalso(pago: any, pagoId: string): Promise<number> {
    const usuario = String(pago?.usuario || '');
    if (!usuario) return 0;
    const ref = this.firebase.db().ref(`mirror/alertas_pagos/${this.safeKey(usuario.toLowerCase())}`);
    const snap = await ref.get();
    const prev = snap.exists() ? snap.val() || {} : {};
    const n = (Number(prev.rechazosFalsos) || 0) + 1;
    const pagos: string[] = Array.isArray(prev.pagos) ? prev.pagos : [];
    await ref.update({
      usuario,
      conjunto: String(pago?.conjunto || prev.conjunto || ''),
      rechazosFalsos: n,
      ultimo: new Date().toISOString(),
      pagos: [...pagos, pagoId].slice(-20),
      _fbWrite: true,
    });
    return n;
  }

  /**
   * Monto que se esperaba recibir con un pago: la cuota del acuerdo, el abono,
   * el monto del beneficio o, en una mensualidad, lo que declaró el propietario.
   */
  private async montoEsperadoDe(pago: any, referencia: string, sugerido?: number): Promise<number> {
    if (Number(pago?.montoEsperado) > 0) return Number(pago.montoEsperado);
    const db = this.firebase.db();
    const cuota = this.vinculoCuota(referencia);
    try {
      if (cuota) {
        const a = (await db.ref(`mirror/acuerdos/${this.safeKey(cuota.acuerdoId)}`).get()).val() || {};
        const c = (Array.isArray(a.cuotas) ? a.cuotas : []).find((q: any) => Number(q?.n) === cuota.cuota);
        if (c) return Number(c.monto) || 0;
      }
      const ac = referencia.match(/ACUERDO:\s*([^\s|]+)/);
      if (ac && !cuota) {
        const a = (await db.ref(`mirror/acuerdos/${this.safeKey(ac[1].trim())}`).get()).val() || {};
        if (Number(a.abonoInicialMonto) > 0) return Number(a.abonoInicialMonto);
      }
      const bn = referencia.match(/BENEFICIO:\s*([^\s|]+)/);
      if (bn) {
        const b = (await db.ref(`mirror/beneficios/${this.safeKey(bn[1].trim())}`).get()).val() || {};
        if (b.tipo === 'plan_meses' && Number(b.montoPago) > 0) return Number(b.montoPago);
      }
    } catch {
      /* sin vínculo legible: se usa el monto declarado */
    }
    if (Number(sugerido) > 0) return Number(sugerido);
    return Number(String(pago?.valor ?? 0).replace(/[^\d.]/g, '')) || 0;
  }

  /**
   * El propietario pagó menos de lo esperado: el pago queda "Parcial" con lo
   * recibido y lo que falta. No se aplica nada (mes, cuota, beneficio) hasta
   * completarlo; el dinero recibido sí cuenta en caja.
   */
  private async marcarParcial(id: string, pago: any, referencia: string, recibido: number, esperado: number) {
    const db = this.firebase.db();
    const faltante = Math.max(0, Math.round((esperado - recibido) * 100) / 100);
    await db.ref(`mirror/pagos/${this.safeKey(id)}`).update({
      estado: 'Parcial',
      valor: String(recibido),
      montoEsperado: esperado,
      faltante,
      fechaRevision: new Date().toISOString(),
      _fbWrite: true,
    });
    const cuota = this.vinculoCuota(referencia);
    if (cuota) {
      await this.aplicarPagoACuota(cuota.acuerdoId, cuota.cuota, 'parcial', id, String(pago.fecha || ''), recibido).catch(() => '');
    } else {
      const ac = referencia.match(/ACUERDO:\s*([^\s|]+)/);
      if (ac) await db.ref(`mirror/acuerdos/${this.safeKey(ac[1].trim())}`).update({ abonoInicialEstado: 'parcial', _fbWrite: true }).catch(() => undefined);
    }
    const bn = referencia.match(/BENEFICIO:\s*([^\s|]+)/);
    if (bn) {
      const bRef = db.ref(`mirror/beneficios/${this.safeKey(bn[1].trim())}`);
      const b = (await bRef.get()).val() || {};
      const sol: any[] = Array.isArray(b.solicitudes) ? b.solicitudes : [];
      await bRef.update({ solicitudes: sol.map((x) => (String(x?.pagoId) === String(id) ? { ...x, estado: 'parcial', faltante } : x)), _fbWrite: true }).catch(() => undefined);
    }
    return faltante;
  }

  /**
   * Revisión del COMPLEMENTO de un pago parcial (lo que faltaba). Al aprobarlo
   * se suma al pago original; si ya completa el monto, el original queda
   * Confirmado y se aplica normalmente (mes, cuota o beneficio).
   */
  private async revisarComplemento(input: any, comp: any, origId: string): Promise<{ success: boolean; message?: string; reservaMsg?: string; parcial?: boolean; faltante?: number }> {
    const db = this.firebase.db();
    const oRef = db.ref(`mirror/pagos/${this.safeKey(origId)}`);
    const oSnap = await oRef.get();
    if (!oSnap.exists()) return { success: false, message: 'No se encontró el pago original de este complemento.' };
    const orig = oSnap.val() || {};
    const cRef = db.ref(`mirror/pagos/${this.safeKey(input.id)}`);
    if (input.estado === 'Rechazado') {
      await cRef.update({
        estado: 'Rechazado',
        motivoRechazo: String(input.motivo || '').slice(0, 300),
        tipoRechazo: String(input.tipoRechazo || ''),
        fechaRevision: new Date().toISOString(),
        _fbWrite: true,
      });
      if (input.tipoRechazo === 'falso') await this.registrarComprobanteFalso(comp, input.id);
      return { success: true, reservaMsg: ' Complemento rechazado; el pago sigue parcial.' };
    }
    const recibido = Number(String(input.valor ?? comp.valor ?? 0).replace(/[^\d.]/g, '')) || 0;
    const total = (Number(String(orig.valor ?? 0).replace(/[^\d.]/g, '')) || 0) + recibido;
    const esperado = Number(orig.montoEsperado) || total;
    const complementos: any[] = Array.isArray(orig.complementos) ? orig.complementos : [];
    // El complemento se integra al original (un solo registro del dinero).
    await db.ref().update({
      [`mirror/pagos/${this.safeKey(origId)}/valor`]: String(total),
      [`mirror/pagos/${this.safeKey(origId)}/complementos`]: [...complementos, { id: input.id, valor: recibido, referencia: String(comp.referencia || ''), fecha: String(comp.fecha || '') }],
      [`mirror/pagos/${this.safeKey(origId)}/_fbWrite`]: true,
      [`mirror/pagos/${this.safeKey(input.id)}`]: null,
    });
    const refOrig = String(orig.referencia || '');
    if (total + 0.5 >= esperado) {
      await oRef.update({ faltante: 0, _fbWrite: true });
      const r = await this.reviewPayment({ id: origId, estado: 'Confirmado', valor: total, completo: true });
      return { ...r, reservaMsg: ` Pago completado.${r.reservaMsg || ''}` };
    }
    const faltante = await this.marcarParcial(origId, orig, refOrig, total, esperado);
    return { success: true, parcial: true, faltante, reservaMsg: ` Sigue parcial: faltan ${faltante}.` };
  }

  /**
   * Aprueba/rechaza un pago. Actualiza su estado y, si su referencia contiene
   * "RESERVA:<id>", pone la reserva vinculada en Activa (Confirmado) o Cancelada
   * (Rechazado).
   */
  async reviewPayment(input: {
    id: string;
    estado: 'Confirmado' | 'Rechazado';
    valor?: string | number;
    referencia?: string;
    /** Rechazo: motivo y tipo ('falso' | 'no_llego' | 'monto' | 'otro'). */
    motivo?: string;
    tipoRechazo?: string;
    /** Confirmación: monto esperado (si el cliente lo sabe) y "aceptar como completo". */
    montoEsperado?: number;
    completo?: boolean;
    /** Quién lo confirmó o rechazó (para el detalle del pago). */
    revisadoPor?: { usuario: string; nombre?: string; rol?: string };
  }): Promise<{ success: boolean; message?: string; reservaMsg?: string; parcial?: boolean; faltante?: number; alertaComprobantes?: number }> {
    const db = this.firebase.db();
    const ref = db.ref(`mirror/pagos/${this.safeKey(input.id)}`);
    const snap = await ref.get();
    if (!snap.exists()) return { success: false, message: 'El pago no existe.' };
    const pago = snap.val();

    const refPago = String(input.referencia ?? pago.referencia ?? '');
    // Complemento de un pago parcial: se suma al pago original.
    const comp = refPago.match(/COMPLEMENTO:\s*([^\s|]+)/);
    if (comp) return this.revisarComplemento(input, pago, comp[1].trim());

    // Pagó menos de lo esperado: queda Parcial (salvo que el admin lo acepte como completo).
    if (input.estado === 'Confirmado' && !input.completo) {
      const recibido = Number(String(input.valor ?? pago.valor ?? 0).replace(/[^\d.]/g, '')) || 0;
      const esperado = await this.montoEsperadoDe(pago, refPago, Number(input.montoEsperado) || undefined);
      if (esperado > 0 && recibido + 0.5 < esperado) {
        const faltante = await this.marcarParcial(input.id, pago, refPago, recibido, esperado);
        return { success: true, parcial: true, faltante, reservaMsg: ` Pago parcial: faltan ${faltante}.` };
      }
    }

    const patch: Record<string, any> = { estado: input.estado, fechaRevision: new Date().toISOString(), _fbWrite: true };
    if (input.revisadoPor?.usuario) patch.revisadoPor = { ...input.revisadoPor, en: patch.fechaRevision, estado: input.estado };
    if (input.valor !== undefined) patch.valor = String(input.valor);
    let alertaComprobantes: number | undefined;
    if (input.estado === 'Rechazado') {
      patch.motivoRechazo = String(input.motivo || '').slice(0, 300);
      patch.tipoRechazo = String(input.tipoRechazo || '');
      if (input.tipoRechazo === 'falso') alertaComprobantes = await this.registrarComprobanteFalso(pago, input.id);
    } else {
      patch.faltante = 0;
    }
    await ref.update(patch);

    // Vínculo con reserva.
    const referencia = String(input.referencia ?? pago.referencia ?? '');
    const match = referencia.match(/RESERVA:\s*([^\s|]+)/);
    let reservaMsg = '';
    if (match) {
      const reservaId = match[1].trim();
      try {
        const rRef = db.ref(`mirror/reservas/${this.safeKey(reservaId)}`);
        const rSnap = await rRef.get();
        if (rSnap.exists()) {
          await rRef.update({ estado: input.estado === 'Confirmado' ? 'Activa' : 'Cancelada', _fbWrite: true });
          reservaMsg = input.estado === 'Confirmado' ? ' La reserva quedó activa.' : ' La reserva fue cancelada.';
        } else {
          reservaMsg = ` (No se encontró la reserva ${reservaId}.)`;
        }
      } catch {
        reservaMsg = ' (Error actualizando la reserva vinculada.)';
      }
    }

    // Vínculo con acuerdo de pago: ACUERDO:<id> en la referencia.
    const matchAcuerdo = referencia.match(/ACUERDO:\s*([^\s|]+)/);
    const vinculoCuota = this.vinculoCuota(referencia);
    if (vinculoCuota) {
      // Pago de una cuota: marca la cuota (no toca el abono inicial).
      try {
        reservaMsg += await this.aplicarPagoACuota(
          vinculoCuota.acuerdoId,
          vinculoCuota.cuota,
          input.estado === 'Confirmado' ? 'pagado' : 'pendiente',
          input.id,
          String(pago.fecha || hoyISO()),
        );
      } catch {
        reservaMsg += ' (Error actualizando la cuota del acuerdo.)';
      }
    } else if (matchAcuerdo) {
      const acuerdoId = matchAcuerdo[1].trim();
      try {
        const aRef = db.ref(`mirror/acuerdos/${this.safeKey(acuerdoId)}`);
        const aSnap = await aRef.get();
        if (aSnap.exists()) {
          if (input.estado === 'Confirmado') {
            await aRef.update({ abonoInicialEstado: 'aceptado', estado: 'activo', _fbWrite: true });
            // Acuerdos anteriores a la cobertura: se aplica ahora (idempotente).
            await this.cubrirMesesAcuerdo(acuerdoId).catch(() => undefined);
            reservaMsg += ' Acuerdo activado.';
          } else {
            await aRef.update({ abonoInicialEstado: 'pendiente', _fbWrite: true });
            // Sin abono no hay acuerdo: los meses cubiertos vuelven a su estado real.
            const rev = await this.revertirCoberturaAcuerdo(acuerdoId, 0).catch(() => null);
            reservaMsg += ' Acuerdo pendiente (abono rechazado).' + (rev?.revertidos?.length ? ` ${rev.revertidos.length} mes(es) vuelven a mora.` : '');
          }
        }
      } catch {
        reservaMsg += ' (Error actualizando el acuerdo vinculado.)';
      }
    }

    // Vínculo con beneficio: BENEFICIO:<id> en la referencia.
    const matchBeneficio = referencia.match(/BENEFICIO:\s*([^\s|]+)/);
    if (matchBeneficio) {
      const beneficioId = matchBeneficio[1].trim();
      try {
        const bRef = db.ref(`mirror/beneficios/${this.safeKey(beneficioId)}`);
        const bSnap = await bRef.get();
        if (bSnap.exists()) {
          const beneficio = bSnap.val();
          const usuario = String(pago.usuario ?? '');
          const solicitantes: string[] = Array.isArray(beneficio.solicitantes) ? beneficio.solicitantes : [];
          const aprobados: string[] = Array.isArray(beneficio.aprobados) ? beneficio.aprobados : [];
          const solicitudes: any[] = Array.isArray(beneficio.solicitudes) ? beneficio.solicitudes : [];
          const marcar = (estado: string, extra: Record<string, any> = {}) =>
            solicitudes.map((s) => (String(s?.pagoId) === String(input.id) ? { ...s, estado, ...extra } : s));
          if (input.estado === 'Confirmado') {
            let meses: string[] = [];
            if (beneficio.tipo === 'plan_meses' && Number(beneficio.mesesCubiertos) > 0) {
              meses = await this.aplicarBeneficioMeses(input.id, beneficio);
            }
            await bRef.update({
              aprobados: aprobados.includes(usuario) ? aprobados : [...aprobados, usuario],
              solicitudes: marcar('aprobada', { meses, fechaAprobacion: new Date().toISOString() }),
              _fbWrite: true,
            });
            reservaMsg += meses.length
              ? ` Beneficio aprobado: quedan pagados ${meses[0]}${meses.length > 1 ? ` a ${meses[meses.length - 1]}` : ''}.`
              : ' Adhesión al beneficio aprobada.';
          } else if (input.estado === 'Rechazado') {
            await bRef.update({
              solicitantes: solicitantes.filter((u) => u !== usuario),
              solicitudes: marcar('rechazada'),
              _fbWrite: true,
            });
            reservaMsg += ' Solicitud de beneficio rechazada.';
          }
        }
      } catch {
        reservaMsg += ' (Error actualizando el beneficio vinculado.)';
      }
    }

    return { success: true, reservaMsg, alertaComprobantes };
  }

  // ==================== OCR / Mercado Pago (claves en el backend) ====================

  /**
   * Analiza un comprobante con Gemini. La geminiKey se lee de Sheets (por
   * conjunto) y NUNCA se expone al cliente.
   * - soloExtraerMonto=true: devuelve { monto }.
   * - soloExtraerMonto=false: devuelve el análisis forense completo.
   */
  async analyzeReceipt(input: {
    conjunto: string;
    imageBase64: string;
    soloExtraerMonto?: boolean;
    // Fondo (tipo de recaudo) al que se paga. Si tiene cuentaRecaudo propia, esa
    // es la cuenta de destino esperada; si no, la llave Bre-B del conjunto.
    tipoRecaudo?: string;
    // true => valida que el destino del comprobante coincida con la cuenta
    // esperada (corre análisis forense aunque no se pida el forense completo).
    validarDestino?: boolean;
  }): Promise<{ success: boolean; message?: string; monto?: number; analysis?: any; iaNoDisponible?: boolean; motivo?: string }> {
    if (!input.imageBase64) return { success: false, message: 'Imagen vacía.' };
    const secrets = await this.properties.getSecretsByConjunto(input.conjunto);
    const geminiKey = secrets?.geminiKey || '';
    if (!geminiKey) return { success: false, message: 'El conjunto no tiene Gemini configurado.' };
    const llaveBreB = secrets?.llaveBreB || '';

    // Cuenta de destino esperada: la del FONDO (cuentaRecaudo) si tiene una
    // propia; si no, la llave Bre-B del conjunto.
    // Todos los métodos de recaudo activos del conjunto (llaves Bre-B y cuentas).
    let cuentaEsperada = llaveBreB;
    try {
      const conjuntos = await this.firebase.liveValues<any>('mirror/conjuntos');
      const n = String(input.conjunto || '').trim().toLowerCase();
      const conj = conjuntos.find((x) => String(x?.nombre || '').trim().toLowerCase() === n || String(x?.id || '').trim().toLowerCase() === n);
      const destinos = conj ? destinosValidos(listaMetodos(conj)) : [];
      if (destinos.length) cuentaEsperada = destinos.join(' o ');
    } catch { /* se usa la llave del conjunto */ }
    if (String(input.tipoRecaudo || '').trim()) {
      try {
        const fondos = await this.funds.list(input.conjunto || '');
        const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();
        const fondo = fondos.find((f: any) => norm(f.nombre) === norm(input.tipoRecaudo));
        const cuentaFondo = String(fondo?.cuentaRecaudo || '').trim();
        if (cuentaFondo) cuentaEsperada = cuentaFondo;
      } catch { /* si falla, se usa la llave del conjunto */ }
    }

    // Imagen reducida (menos cuota y más rápido) y caché por imagen: el mismo
    // comprobante no se le vuelve a preguntar a la IA durante unas horas.
    const img = await reducirImagen(input.imageBase64);
    const soloMonto = !!input.soloExtraerMonto && !input.validarDestino;
    const kCache = claveCache('comprobante', soloMonto ? 'monto' : 'forense', cuentaEsperada, img.data);
    const enCache = leerCache<{ success: boolean; monto?: number; analysis?: any }>(kCache);
    if (enCache) return enCache;

    const hoy = hoyColombia();
    const noDisponible = (motivo?: string, message?: string) => ({
      success: false,
      iaNoDisponible: motivo !== 'clave',
      motivo,
      message: message || 'La lectura automática del comprobante no está disponible en este momento.',
    });

    // Modo admin: solo extraer el monto (salvo que se pida validar destino).
    if (soloMonto) {
      const r = await generarConIA({
        apiKey: geminiKey,
        json: true,
        timeoutMs: 15000,
        deadlineMs: 25000,
        parts: [
          { text: 'Extrae SOLO el monto total pagado de este comprobante colombiano. Responde únicamente JSON {"monto": numero_entero_en_pesos}. En Colombia el punto separa miles y la coma decimales (ej: "60.000,00"=60000, "$120.000"=120000). Si no lo identificas, {"monto": 0}.' },
          { inlineData: { mimeType: img.mimeType, data: img.data } },
        ],
      });
      if (!r.ok) return noDisponible(r.motivo, r.message);
      const j = parsearJsonIA<{ monto?: number }>(r.text || '');
      const monto = Math.max(0, Math.round(Number(j?.monto ?? String(r.text).replace(/\D/g, '')) || 0));
      const out = { success: true, monto };
      guardarCache(kCache, out);
      return out;
    }

    // Modo propietario: análisis forense completo.
    const prompt = `Fecha de hoy: ${hoy} (Colombia). Un comprobante con fecha igual o anterior a hoy es normal; no lo marques como sospechoso por el año.

Eres un perito forense digital especializado en detectar fraude en comprobantes de pago bancarios (Nequi, Daviplata, Bancolombia, transferencias Bre-B en Colombia). Analiza esta imagen con rigor y responde SOLO en JSON exacto (sin markdown, sin backticks):
{"esComprobante": true/false, "esAutentico": true/false, "tipoAlteracion": "ninguna|edicion|generada_ia|sospechosa", "nivelRiesgo": "bajo|medio|alto", "destinatarioCorrecto": true/false, "monto": numero, "numeroOperacion": "texto", "concepto": "texto", "motivo": "texto"}

Definiciones:
1. esComprobante: true si la imagen es un comprobante/recibo de pago, transferencia bancaria o captura de transacción. false si es una foto normal, selfie, paisaje o documento no financiero.

2. esAutentico: true SOLO si la imagen parece una captura de pantalla ORIGINAL, no editada ni generada. false si detectas CUALQUIER señal de manipulación.

3. tipoAlteracion (clasifica el tipo de alteración detectada):
   - "ninguna": captura original sin señales de manipulación.
   - "edicion": la imagen fue EDITADA (Photoshop/apps de edición). Señales: números o texto con tipografía, tamaño, grosor o alineación distinta al resto; montos/fechas/nombres que se ven "pegados" o con fondo ligeramente diferente; halos, bordes borrosos o pixeles irregulares alrededor de cifras clave (monto, fecha, destinatario, referencia); compresión JPEG desigual por zonas; interlineado o kerning inconsistente en una sola línea.
   - "generada_ia": la imagen fue CREADA/SINTETIZADA por IA generativa. Señales: texto que parece correcto de lejos pero tiene letras deformes, caracteres inventados o "borrosos" al detalle; logos de banco con proporciones o detalles incorrectos; QR con patrón irregular o no cuadrado; iconos deformados; texturas de fondo demasiado "limpias" o repetitivas; sombras y ruido antinaturales; datos incoherentes (fecha imposible, referencia con formato raro).
   - "sospechosa": hay indicios que no puedes clasificar con certeza pero que restan credibilidad.

4. nivelRiesgo: "alto" si estás bastante seguro de edición o generación por IA; "medio" si hay indicios claros pero no concluyentes; "bajo" si parece auténtico.

5. destinatarioCorrecto: ${cuentaEsperada ? `true si la cuenta/llave/número de DESTINO del comprobante (a quién se transfirió) contiene o coincide con "${cuentaEsperada}". Si hay varias separadas por " o ", basta con que coincida una. Compara ignorando espacios y guiones. false si es claramente diferente o no se puede verificar.` : 'true (no hay cuenta configurada para verificar).'}

6. monto: valor entero total pagado en pesos colombianos. En Colombia el punto es separador de miles y la coma decimales. Ej: "60.000,00"=60000, "$120.000"=120000, "1.200.000"=1200000. Solo el número entero sin puntos ni comas. Si no lo identificas, 0.

7. numeroOperacion: el número de operación, referencia, comprobante o aprobación de la transacción, tal como aparece (solo letras y números). "" si no lo hay.

8. concepto: el texto de concepto, descripción o mensaje de la transferencia, tal como aparece (ej: "Mes Diciembre 2026"). "" si no lo hay.

9. motivo: explica en 1-2 frases concretas QUÉ señales viste (dónde y por qué). Si es auténtico, di "Sin señales de alteración".

Sé conservador: si NO hay evidencia real de manipulación, marca esAutentico=true y tipoAlteracion="ninguna". No inventes fraude donde no lo hay. Responde SOLO el JSON.`;
    const r = await generarConIA({
      apiKey: geminiKey,
      json: true,
      timeoutMs: 20000,
      deadlineMs: 35000,
      parts: [{ text: prompt }, { inlineData: { mimeType: img.mimeType, data: img.data } }],
    });
    if (!r.ok) return noDisponible(r.motivo, r.message);
    const analysis = parsearJsonIA<any>(r.text || '');
    if (!analysis) {
      // La IA respondió pero no en JSON: al menos intentar el monto.
      const monto = parseInt(String(r.text).replace(/\D/g, ''), 10) || 0;
      return { success: true, monto, analysis: null };
    }
    const out = {
      success: true,
      monto: Math.max(0, Math.round(Number(analysis?.monto) || 0)),
      analysis: {
        esComprobante: !!analysis.esComprobante,
        esAutentico: !!analysis.esAutentico,
        tipoAlteracion: analysis.tipoAlteracion || (analysis.esAutentico ? 'ninguna' : 'sospechosa'),
        nivelRiesgo: analysis.nivelRiesgo || (analysis.esAutentico ? 'bajo' : 'medio'),
        destinatarioCorrecto: !!analysis.destinatarioCorrecto,
        numeroOperacion: String(analysis.numeroOperacion ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64),
        concepto: String(analysis.concepto ?? '').slice(0, 200),
        motivo: analysis.motivo || '',
        checkedDestinatario: !!cuentaEsperada,
        cuentaEsperada,
      },
    };
    guardarCache(kCache, out);
    return out;
  }

  /**
   * Chat de finanzas con Genkit + Gemini (ver finance-chat.ai.ts). La geminiKey
   * se resuelve por conjunto y NUNCA se expone al cliente. El cliente envía la
   * pregunta, el historial y un contexto financiero ya resumido; la IA puede
   * además consultar en vivo el estado de pago de los propietarios.
   */
  async financeChat(input: {
    conjunto: string;
    question?: string;
    context?: string;
    history?: ChatTurn[];
    year?: number;
  }): Promise<{ success: boolean; message?: string; text?: string }> {
    const secrets = await this.properties.getSecretsByConjunto(input.conjunto);
    const geminiKey = secrets?.geminiKey || '';
    if (!geminiKey) {
      return { success: false, message: 'El conjunto no tiene Gemini configurado. Agrega la API key en Conjuntos.' };
    }
    const year = Number(input.year) || new Date().getFullYear();
    return runFinanceChat({
      apiKey: geminiKey,
      conjunto: input.conjunto,
      year,
      question: String(input.question || ''),
      history: Array.isArray(input.history) ? input.history : [],
      context: String(input.context || '').slice(0, 20000),
      loadOwners: async (conjunto, y) => {
        const list = await this.getAdminList(conjunto, y);
        return list.map((it) => ({
          nombre: it.name,
          unidad: it.unit || '',
          estado: (it.pendingCount > 0 ? 'por confirmar' : it.isAlDia ? 'al día' : 'en mora') as OwnerRow['estado'],
          mesesPagados: it.paidCount,
          mesesAplicables: it.totalApplicable,
          meses: it.months,
          pagadoEnElAnio: it.paidTotal,
        }));
      },
    });
  }

  /**
   * Crea una preferencia de Mercado Pago. La mercadoPagoKey se lee de Sheets
   * (por conjunto) y NUNCA se expone al cliente. Registra los pagos como
   * "Procesando" en mirror/pagos (con _fbWrite) con el external_reference.
   */
  async createPreference(input: {
    conjunto: string;
    usuario: string;
    nombre?: string;
    meses?: string[];
    monto?: number;
    concepto?: string;
    preferredMethod?: string;
    /** Meses de uno o varios años. Si no viene, `meses` se toman del `anio` indicado (o el actual). */
    periodos?: Array<{ mes: string; anio: number }>;
    anio?: number;
    successUrl?: string;
    failureUrl?: string;
    pendingUrl?: string;
    pagadoPor?: { usuario: string; nombre: string; rol: string } | null;
  }): Promise<{ success: boolean; message?: string; init_point?: string; preference_id?: string; external_reference?: string }> {
    const secrets = await this.properties.getSecretsByConjunto(input.conjunto);
    const accessToken = secrets?.mercadoPagoKey || '';
    if (!accessToken) return { success: false, message: 'El conjunto no tiene Mercado Pago configurado.' };

    const monto = Number(input.monto ?? secrets?.cuotaMonto ?? 0);
    if (!monto || monto <= 0) return { success: false, message: 'Monto inválido.' };

    const nombreMostrar = input.nombre || input.usuario;
    // Antes el año era SIEMPRE el actual: pagar enero del año siguiente quedaba
    // registrado como enero del año en curso.
    const pedidos = input.periodos?.length
      ? input.periodos
      : (input.meses || []).map((mes) => ({ mes, anio: Number(input.anio) || new Date().getFullYear() }));
    let periodos: Array<{ mes: string; anio: number }> = [];
    if (pedidos.length > 0) {
      const v = await this.validarPeriodos(input.usuario, pedidos);
      if (!v.ok) return { success: false, message: v.message };
      periodos = v.periodos;
    }

    const items = periodos.length > 0
      ? periodos.map((p) => ({
          title: `Administración ${p.mes} ${p.anio}`,
          description: `Pago administración ${input.conjunto} - ${nombreMostrar}`,
          quantity: 1,
          currency_id: 'COP',
          unit_price: monto,
        }))
      : [{
          title: input.concepto || 'Pago Administración',
          description: `Pago ${input.conjunto} - ${nombreMostrar}`,
          quantity: 1,
          currency_id: 'COP',
          unit_price: monto,
        }];

    const externalReference = `GOPASE-${input.usuario}-${Date.now()}`;
    const paymentMethods =
      input.preferredMethod === 'nequi' || input.preferredMethod === 'daviplata'
        ? { excluded_payment_types: [{ id: 'credit_card' }, { id: 'debit_card' }, { id: 'ticket' }] }
        : {};

    const payload = {
      items,
      payer: { name: nombreMostrar },
      external_reference: externalReference,
      payment_methods: paymentMethods,
      back_urls: {
        success: input.successUrl || `${frontendUrl()}/app/payments?status=success`,
        failure: input.failureUrl || `${frontendUrl()}/app/payments?status=failure`,
        pending: input.pendingUrl || `${frontendUrl()}/app/payments?status=pending`,
      },
      auto_return: 'approved',
      statement_descriptor: 'GOPASE ADM',
    };

    try {
      const mpResp = await fetch('https://api.mercadopago.com/checkout/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify(payload),
      });
      const mpResult: any = await mpResp.json();
      if (mpResp.status !== 201) {
        return { success: false, message: `Error de Mercado Pago: ${mpResult?.message || 'desconocido'}` };
      }

      // Registrar los pagos como "Procesando" en mirror/pagos (no en Sheets).
      const db = this.firebase.db();
      const updates: Record<string, any> = {};
      const hoy = hoyISO();
      const base = Date.now().toString();
      const registrar = (id: string, concepto: string) => {
        updates[`mirror/pagos/${this.safeKey(id)}`] = {
          id, usuario: input.usuario, usuarioId: input.usuario, concepto,
          valor: String(monto), fecha: hoy, estado: 'Procesando',
          referencia: externalReference, conjunto: input.conjunto || '',
          createdAt: new Date().toISOString(), _fbWrite: true,
          ...(input.pagadoPor?.usuario ? { pagadoPor: input.pagadoPor } : {}),
        };
      };
      if (periodos.length > 0) {
        periodos.forEach((p, j) => registrar(`${base}-${j}`, `Administración ${p.mes} ${p.anio}`));
      } else {
        registrar(base, input.concepto || 'Pago Administración');
      }
      await db.ref().update(updates);

      return {
        success: true,
        init_point: mpResult.init_point,
        preference_id: mpResult.id,
        external_reference: externalReference,
      };
    } catch (e: any) {
      this.logger.error(`createPreference falló: ${e?.message}`);
      return { success: false, message: e?.message || 'Error creando la preferencia de pago' };
    }
  }
}
