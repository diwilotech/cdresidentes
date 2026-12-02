// Ingreso con Google (y luego otros proveedores) a través de Diwilo. Igual en todas las apps de Diwilo.
//
//  1. Ingreso: el botón «Continuar con Google» lleva a https://diwilo.com/ingreso/google?app=<DIWILO_APP>.
//     Diwilo hace todo con Google y llama aquí por el service binding (Platform.call) a
//     POST /api/platform/ingreso-externo { proveedor, sub, email, email_verificado, nombre, asociar } → { token }.
//     Se reconoce a la persona por su cuenta de Google ya asociada o, si no, por su correo (verificado por Google).
//     Luego Diwilo lleva el navegador a GET /api/auth/externo?t=<token>: pase de un solo uso (2 min) → sesión.
//  2. Asociar: quien entra con otro correo pide aquí un pase (POST /api/auth/externo/asociar, con sesión) y va a
//     Diwilo con &asociar=<pase>; al volver, su cuenta de Google queda asociada a su usuario.
// Tablas: ingreso_pases, usuarios_proveedores (migración «ingreso_externo»).
import { json, readJson, HttpError } from '../lib/http.js';
import { db } from '../lib/db.js';
import { userByEmail, userBusinesses, createSession, sessionCookie, sha256Hex, randomHex } from '../lib/auth.js';

const PROVEEDORES = { google: 'Google' };
const PASE_MIN = 2;

async function crearPase(env, userId, tipo, minutos = PASE_MIN) {
  const token = randomHex(24);
  await db(env).run('DELETE FROM ingreso_pases WHERE expira < ?', Date.now());
  await db(env).run('INSERT INTO ingreso_pases (hash, user_id, tipo, expira) VALUES (?, ?, ?, ?)', await sha256Hex(token), userId, tipo, Date.now() + minutos * 60000);
  return token;
}
// Usa el pase una sola vez: devuelve el user_id o null
async function usarPase(env, token, tipo) {
  if (!/^[a-f0-9]{40,64}$/.test(String(token || ''))) return null;
  const h = await sha256Hex(token);
  const p = await db(env).first('SELECT * FROM ingreso_pases WHERE hash = ? AND tipo = ?', h, tipo);
  if (!p) return null;
  await db(env).run('DELETE FROM ingreso_pases WHERE hash = ?', h);
  return p.expira >= Date.now() ? p.user_id : null;
}

export function routes(r) {
  // Diwilo pide el pase (solo por el service binding)
  r.post('/api/platform/ingreso-externo', 'platform', async (c) => {
    const b = await readJson(c.req);
    const prov = String(b.proveedor || ''), sub = String(b.sub || '').slice(0, 200), email = String(b.email || '').trim().toLowerCase();
    if (!PROVEEDORES[prov] || !sub) throw new HttpError(400, 'Datos de ingreso incompletos');
    let userId = null;
    if (b.asociar) {
      userId = await usarPase(c.env, b.asociar, 'asociar');
      if (!userId) throw new HttpError(400, 'El enlace para asociar venció. Vuelve a la app y toca otra vez «Asociar Google».');
      const otro = await db(c.env).first('SELECT user_id FROM usuarios_proveedores WHERE proveedor = ? AND sub = ?', prov, sub);
      if (otro && otro.user_id !== userId) throw new HttpError(409, `Esa cuenta de ${PROVEEDORES[prov]} ya está asociada a otro usuario de la app.`);
    } else {
      userId = (await db(c.env).first('SELECT user_id FROM usuarios_proveedores WHERE proveedor = ? AND sub = ?', prov, sub))?.user_id || null;
      if (!userId && email && b.email_verificado) userId = (await userByEmail(c.env, email))?.id || null;
      if (!userId) throw new HttpError(404, `No hay una cuenta en esta app con ${email || 'ese correo'}. Entra con tu correo y contraseña y asocia tu cuenta de ${PROVEEDORES[prov]} desde el menú de tu usuario, o pide que te inviten.`);
    }
    const u = await db(c.env).first('SELECT id, pin_hash FROM users WHERE id = ?', userId);
    if (!u) throw new HttpError(404, 'Usuario no encontrado');
    if (!u.pin_hash) throw new HttpError(409, 'Primero abre el enlace de invitación que te enviaron y crea tu contraseña; después ya puedes entrar con Google.');
    await db(c.env).run(`INSERT INTO usuarios_proveedores (proveedor, sub, user_id, email, created_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(proveedor, sub) DO UPDATE SET user_id = excluded.user_id, email = excluded.email`, prov, sub, userId, email || null, Date.now());
    return json({ token: await crearPase(c.env, userId, 'entrar') });
  });

  // El navegador llega con el pase: abre la sesión y entra al panel
  r.get('/api/auth/externo', 'public', async (c) => {
    const userId = await usarPase(c.env, new URL(c.req.url).searchParams.get('t'), 'entrar');
    const inicio = new URL('/', c.req.url).toString();
    if (!userId) return new Response(null, { status: 302, headers: { location: `${inicio}#ingreso=vencido` } });
    const user = await db(c.env).first('SELECT * FROM users WHERE id = ?', userId);
    if (!user) return new Response(null, { status: 302, headers: { location: `${inicio}#ingreso=vencido` } });
    const bizs = await userBusinesses(c.env, user);
    const token = await createSession(c.env, user, bizs.length === 1 ? bizs[0].id : null);
    return new Response(null, { status: 302, headers: { location: inicio, 'set-cookie': sessionCookie(token, c.req), 'cache-control': 'no-store' } });
  });

  // Asociar una cuenta de Google al usuario de la sesión (para quien entra con un correo que no es el de Google)
  r.post('/api/auth/externo/asociar', 'session', async (c) => {
    const prov = String((await readJson(c.req).catch(() => ({}))).proveedor || 'google');
    if (!PROVEEDORES[prov]) throw new HttpError(400, 'Proveedor no válido');
    const pase = await crearPase(c.env, c.session.user_id, 'asociar', 10);
    return json({ url: `${c.env.DIWILO_URL || 'https://diwilo.com'}/ingreso/${prov}?app=${encodeURIComponent(c.env.DIWILO_APP || '')}&asociar=${pase}` });
  });
  r.get('/api/auth/externo/cuentas', 'session', async (c) => json({
    rows: await db(c.env).all('SELECT proveedor, email, created_at FROM usuarios_proveedores WHERE user_id = ? ORDER BY created_at', c.session.user_id),
    entrar: c.env.DIWILO_APP ? `${c.env.DIWILO_URL || 'https://diwilo.com'}/ingreso/google?app=${encodeURIComponent(c.env.DIWILO_APP)}` : null,
  }));
  r.delete('/api/auth/externo/cuentas/:proveedor', 'session', async (c) => {
    await db(c.env).run('DELETE FROM usuarios_proveedores WHERE user_id = ? AND proveedor = ?', c.session.user_id, c.params.proveedor);
    return json({ ok: true });
  });
}
