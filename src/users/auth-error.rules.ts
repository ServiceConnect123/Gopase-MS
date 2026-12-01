/**
 * Mensaje claro (en español) para un error de Firebase Auth al crear, editar
 * o eliminar un usuario. Antes llegaba el texto crudo en inglés, p. ej. "The
 * email address is already in use by another account".
 */
const MENSAJES: Record<string, string> = {
  'auth/email-already-exists': 'Ya existe una cuenta con ese correo. Usa otro correo o edita la cuenta existente.',
  'auth/uid-already-exists': 'Ya existe una cuenta con ese usuario.',
  'auth/phone-number-already-exists': 'Ya existe una cuenta con ese celular.',
  'auth/invalid-email': 'El correo no es válido.',
  'auth/invalid-password': 'La contraseña debe tener al menos 6 caracteres.',
  'auth/invalid-phone-number': 'El celular no es válido.',
  'auth/user-not-found': 'El usuario no existe.',
};

export function mensajeErrorAuth(err: any, porDefecto: string): string {
  const code = String(err?.code || err?.errorInfo?.code || '');
  if (MENSAJES[code]) return MENSAJES[code];
  const msg = String(err?.message || '');
  // Mensajes propios (en español) se respetan; los técnicos se ocultan.
  return msg && !/^(the |firebase|auth\/|error:)/i.test(msg) && !code ? msg : porDefecto;
}
