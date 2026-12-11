/**
 * Lista de residentes para portería: nombre, unidad y si está al día.
 * Nunca montos, meses ni teléfonos: solo lo que el vigilante necesita.
 */
export type ResidentePorteria = {
  usuario: string;
  nombre: string;
  unidad: string;
  estado: 'al_dia' | 'en_mora' | 'sin_dato';
};

export function residentesParaPorteria(lista: any[]): ResidentePorteria[] {
  return (Array.isArray(lista) ? lista : [])
    .map((o) => ({
      usuario: String(o?.username || ''),
      nombre: String(o?.name || o?.username || ''),
      unidad: String(o?.unit || ''),
      estado: (o?.sinInicioCobro ? 'sin_dato' : o?.isAlDia ? 'al_dia' : 'en_mora') as ResidentePorteria['estado'],
    }))
    .filter((r) => r.usuario)
    .sort((a, b) => a.unidad.localeCompare(b.unidad, 'es', { numeric: true }) || a.nombre.localeCompare(b.nombre, 'es'));
}
