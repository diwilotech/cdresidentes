-- Ingreso con Google (y luego otros proveedores) a través de Diwilo: pases de un solo uso y cuentas asociadas (src/api/ingreso-externo.js).
CREATE TABLE IF NOT EXISTS ingreso_pases (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, tipo TEXT NOT NULL, expira INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS usuarios_proveedores (
  proveedor TEXT NOT NULL, sub TEXT NOT NULL, user_id TEXT NOT NULL, email TEXT, created_at INTEGER,
  PRIMARY KEY (proveedor, sub)
);
CREATE INDEX IF NOT EXISTS usuarios_proveedores_user ON usuarios_proveedores (user_id);
