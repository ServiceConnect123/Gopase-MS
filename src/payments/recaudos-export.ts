import * as ExcelJS from 'exceljs';
import { filasBalances, filasMovimientos, filasTraslados } from './recaudos-export.rules';

const MONEDA = '"$"#,##0;[Red]-"$"#,##0';

/** Excel con los balances de los tipos de recaudo distintos al de administración. */
export async function excelBalancesRecaudos(resumen: any, opts: { conjunto: string; year: number }): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'GoPase';
  wb.created = new Date();

  const encabezado = (ws: ExcelJS.Worksheet, titulo: string) => {
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
    ws.views = [{ state: 'frozen', ySplit: 1 }];
    ws.headerFooter.oddHeader = titulo;
  };

  // 1. Balances
  const balances = filasBalances(resumen);
  const ws = wb.addWorksheet('Balances');
  ws.columns = [
    { header: 'Tipo de recaudo', key: 'tipo', width: 28 },
    { header: 'Dónde está el dinero', key: 'caja', width: 20 },
    { header: 'Uso restringido', key: 'usoRestringido', width: 15 },
    { header: 'Saldo inicial', key: 'saldoInicial', width: 16, style: { numFmt: MONEDA } },
    { header: `Recaudado ${opts.year}`, key: 'recaudado', width: 16, style: { numFmt: MONEDA } },
    { header: `Gastado ${opts.year}`, key: 'gastado', width: 16, style: { numFmt: MONEDA } },
    { header: 'Traslados (+ entra / − sale)', key: 'traslados', width: 22, style: { numFmt: MONEDA } },
    { header: 'Ajustes', key: 'ajustes', width: 14, style: { numFmt: MONEDA } },
    { header: 'Saldo', key: 'saldo', width: 16, style: { numFmt: MONEDA } },
    { header: `Meta ${opts.year}`, key: 'meta', width: 16, style: { numFmt: MONEDA } },
  ];
  encabezado(ws, `${opts.conjunto} · Balances por tipo de recaudo ${opts.year}`);
  balances.forEach((b) => ws.addRow(b));
  if (balances.length) {
    const total = ws.addRow({
      tipo: 'Total',
      recaudado: balances.reduce((s, b) => s + b.recaudado, 0),
      gastado: balances.reduce((s, b) => s + b.gastado, 0),
      traslados: balances.reduce((s, b) => s + b.traslados, 0),
      saldo: balances.reduce((s, b) => s + b.saldo, 0),
    });
    total.font = { bold: true };
  } else {
    ws.addRow({ tipo: 'No hay tipos de recaudo distintos al de administración.' });
  }
  ws.addRow({});
  ws.addRow({ tipo: 'Caja propia: saldo separado con arrastre de años anteriores. Caja general: el dinero está mezclado con administración; el saldo es el neto del año (recaudado − gastado ± traslados).' });
  ws.addRow({ tipo: `Generado el ${new Date().toISOString().slice(0, 10)} desde GoPase.` });

  // 2. Movimientos de las cajas propias
  const movs = filasMovimientos(resumen);
  const wm = wb.addWorksheet('Movimientos');
  wm.columns = [
    { header: 'Fecha', key: 'fecha', width: 12 },
    { header: 'Tipo de recaudo', key: 'tipoRecaudo', width: 26 },
    { header: 'Movimiento', key: 'movimiento', width: 12 },
    { header: 'Descripción', key: 'descripcion', width: 46 },
    { header: 'Monto', key: 'monto', width: 16, style: { numFmt: MONEDA } },
  ];
  encabezado(wm, `${opts.conjunto} · Movimientos ${opts.year}`);
  movs.forEach((m) => wm.addRow(m));
  if (!movs.length) wm.addRow({ descripcion: 'Sin movimientos en cajas propias este año.' });

  // 3. Traslados
  const tras = filasTraslados(resumen);
  const wt = wb.addWorksheet('Traslados');
  wt.columns = [
    { header: 'Fecha', key: 'fecha', width: 12 },
    { header: 'Desde', key: 'desde', width: 24 },
    { header: 'Hacia', key: 'hacia', width: 24 },
    { header: 'Monto', key: 'monto', width: 16, style: { numFmt: MONEDA } },
    { header: 'Tipo', key: 'tipo', width: 20 },
    { header: 'Motivo', key: 'motivo', width: 40 },
  ];
  encabezado(wt, `${opts.conjunto} · Traslados ${opts.year}`);
  tras.forEach((t) => wt.addRow(t));
  if (!tras.length) wt.addRow({ motivo: 'Sin traslados este año.' });

  return Buffer.from(await wb.xlsx.writeBuffer());
}
