// inventario: trae de Effi el stock de cada artículo (por bodega), sus ventas y los avisos para bodega, y los guarda en
// inv_articulos / inv_devoluciones para el módulo 📦 Inventario. Usa el MCP de Effi con la API key de cada empresa.
//
// POST /functions/v1/inventario?parte=stock         (cabecera x-sync-token) ← cron cada 10 min
//   Catálogo de artículos vigentes con stock por bodega, stock mínimo/óptimo y unidades en órdenes de compra.
// POST /functions/v1/inventario?parte=movimientos   ← cron cada 30 min
//   Unidades vendidas por artículo en 7 días, en dias_ventas y en dias_sin_movimiento (remisiones y/o facturas de venta
//   agrupadas por artículo, según inv_ajustes.fuente_ventas); salidas por ajustes de inventario (lista rotacion_ajustes
//   del bloque inventario); y guías devueltas cuya remisión no tiene la devolución registrada en Effi.
// Sin "parte" hace las dos. Las empresas van en paralelo y dentro de cada una las consultas una tras otra (Effi limita las
// peticiones por llave).

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const MCP = 'https://effi.com.co/mcp';
const DAY_MS = 86_400_000;
const PAUSA_MS = 500;
const DEVOLUCIONES_POR_PASADA = 20;

async function rpc(fn: string, body: unknown) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`supabase ${fn} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const num = (v: unknown) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : 0;
};
type Fila = Record<string, unknown>;

// Cliente MCP mínimo (HTTP "streamable"): una sesión por empresa; reintenta si Effi pide esperar (429).
class Mcp {
  sid: string | null = null;
  id = 1;
  constructor(private key: string) {}
  async rpc(method: string, params?: unknown, notificacion = false) {
    for (let intento = 0; ; intento++) {
      const h: Record<string, string> = { Authorization: `Bearer ${this.key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
      if (this.sid) h['Mcp-Session-Id'] = this.sid;
      const body = notificacion ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: this.id++, method, params };
      const res = await fetch(MCP, { method: 'POST', headers: h, body: JSON.stringify(body) });
      if ((res.status === 429 || res.status >= 500) && intento < 4) {
        await sleep(Number(res.headers.get('retry-after') ?? 10) * 1000);
        continue;
      }
      this.sid = res.headers.get('Mcp-Session-Id') ?? this.sid;
      const txt = await res.text();
      if (!res.ok) throw new Error(`MCP ${method} HTTP ${res.status}: ${txt.slice(0, 200)}`);
      if (notificacion || !txt.trim()) return null;
      const datos = txt.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
      return JSON.parse(datos.length ? datos[datos.length - 1] : txt);
    }
  }
  async iniciar() {
    await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'effi-connect-inventario', version: '1' } });
    await this.rpc('notifications/initialized', undefined, true).catch(() => {});
  }
  // Llama una herramienta del MCP de Effi y devuelve su JSON.
  async tool<T = Fila>(name: string, args: Record<string, unknown>): Promise<T> {
    const r = await this.rpc('tools/call', { name, arguments: args });
    const texto = r?.result?.content?.[0]?.text;
    if (r?.result?.isError || !texto) throw new Error(`${name} ${String(args.recurso ?? args.bloque ?? '')}: ${String(texto ?? JSON.stringify(r?.error ?? r)).slice(0, 200)}`);
    await sleep(PAUSA_MS);
    return JSON.parse(texto) as T;
  }
}

type Cuenta = { slug: string; tz_offset_min: number; dias_ventas: number; dias_sin_movimiento: number; dias_revision: number; fuente_ventas: string };

// Día de hoy en la zona de la empresa y el día que empieza una ventana de n días (incluido hoy).
const diaLocal = (tzMin: number, atras = 0) => new Date(Date.now() + tzMin * 60_000 - atras * DAY_MS).toISOString().slice(0, 10);

// Artículo de Effi → fila de inv_articulos. stock_empresa solo llega con permiso de stock; si falta se suman las bodegas.
function articulo(a: Fila) {
  const lista = (a.lista_stock_bodegas ?? a.stock_bodegas ?? []) as Fila[];
  const bodegas = lista.map((b) => ({ bodega: num(b.bodega), nombre: String(b.nombre_bodega ?? b.bodega ?? ''), stock: num(b.stock) }));
  const foto = typeof a.url_foto === 'string' && a.url_foto.startsWith('https://') ? a.url_foto : null;
  return {
    id: num(a.id),
    referencia: a.referencia ? String(a.referencia) : null,
    nombre: String(a.descripcion ?? ''),
    categoria: a.nombre_categoria ? String(a.nombre_categoria) : null,
    marca: a.nombre_marca ? String(a.nombre_marca) : null,
    t_articulo: a.t_articulo == null ? null : num(a.t_articulo),
    gestion_stock: a.gestion_stock == null ? null : num(a.gestion_stock),
    stock: a.stock_empresa == null ? bodegas.reduce((s, b) => s + b.stock, 0) : num(a.stock_empresa),
    stock_minimo: num(a.stock_minimo),
    stock_optimo: num(a.stock_optimo),
    stock_orden_c: num(a.stock_empresa_orden_c),
    costo: num(a.p_costo_promedio),
    bodegas,
    foto,
  };
}

async function stock(c: Cuenta, mcp: Mcp) {
  const inicio = new Date().toISOString();
  let n = 0;
  for (let pagina = 1; ; pagina++) {
    const r = await mcp.tool<{ data?: Fila[]; paginacion?: { total_paginas?: number } }>('consultar_recurso', { recurso: 'articulo', pagina, por_pagina: 100 });
    const filas = (r.data ?? []).map(articulo).filter((a) => a.id > 0);
    if (filas.length) n += await rpc('inv_guardar_articulos', { p_cuenta: c.slug, p_filas: filas });
    if (pagina >= num(r.paginacion?.total_paginas ?? 1) || !filas.length) break;
  }
  // Pasada completa: los que no vinieron ya no están vigentes en Effi.
  const borrados = await rpc('inv_cerrar_articulos', { p_cuenta: c.slug, p_inicio: inicio });
  return { articulos: n, borrados };
}

// Unidades vendidas por artículo entre desde y hoy, sumando las fuentes elegidas.
async function vendidas(c: Cuenta, mcp: Mcp, desde: string, hasta: string) {
  const recursos = c.fuente_ventas === 'remisiones' ? ['remision_v'] : c.fuente_ventas === 'facturas' ? ['factura_v'] : ['remision_v', 'factura_v'];
  const total = new Map<number, number>();
  for (const recurso of recursos) {
    const r = await mcp.tool<{ data?: Fila[] }>('consultar_recurso', { recurso, agrupar_por: 'articulo', limite: 1000, filtros: { desde, hasta } });
    for (const g of r.data ?? []) {
      const id = num(g.clave);
      if (id > 0) total.set(id, (total.get(id) ?? 0) + num(g.unidades));
    }
  }
  return total;
}

async function movimientos(c: Cuenta, mcp: Mcp) {
  const hoy = diaLocal(c.tz_offset_min);
  const ventanas = {
    hasta: hoy,
    d7: diaLocal(c.tz_offset_min, 6),
    ventana: diaLocal(c.tz_offset_min, c.dias_ventas - 1),
    movimiento: diaLocal(c.tz_offset_min, c.dias_sin_movimiento - 1),
    revision: diaLocal(c.tz_offset_min, c.dias_revision - 1),
    fuente: c.fuente_ventas,
  };
  const r: Record<string, unknown> = {};

  // Ventas (si una ventana falla no se pisan las cifras anteriores).
  let ventas: unknown = null;
  try {
    const [v7, vv, vm] = [
      await vendidas(c, mcp, ventanas.d7, hoy),
      await vendidas(c, mcp, ventanas.ventana, hoy),
      await vendidas(c, mcp, ventanas.movimiento, hoy),
    ];
    const ids = new Set([...v7.keys(), ...vv.keys(), ...vm.keys()]);
    ventas = [...ids].map((id) => ({ id, v7: v7.get(id) ?? 0, vventana: vv.get(id) ?? 0, vmov: vm.get(id) ?? 0 }));
    r.ventas = (ventas as unknown[]).length;
  } catch (e) {
    r.ventas = { error: (e as Error).message };
  }

  // Salidas por ajustes de inventario en la ventana de revisión.
  let ajustes: unknown = null;
  try {
    const inv = await mcp.tool<{ rotacion_ajustes?: { total?: number | null; filas?: Fila[] } }>('indicadores', { bloque: 'inventario', desde: ventanas.revision, hasta: hoy });
    if (inv.rotacion_ajustes && inv.rotacion_ajustes.total != null) {
      ajustes = (inv.rotacion_ajustes.filas ?? []).map((f) => ({ id: num(f.id), cantidad: num(f.cantidad), ajustes: num(f.ajustes), responsable: f.responsable ? String(f.responsable) : null }));
      r.ajustes = (ajustes as unknown[]).length;
    } else r.ajustes = 'sin calcular todavía en Effi';
  } catch (e) {
    r.ajustes = { error: (e as Error).message };
  }
  await rpc('inv_guardar_movimientos', { p_cuenta: c.slug, p_ventas: ventas, p_ajustes: ajustes, p_ventanas: ventanas });

  // Guías devueltas: ¿su remisión tiene la devolución registrada? Si no, el producto volvió pero no se reingresó.
  try {
    const pendientes: { sucursal: number; id: number; guia: string | null; fecha: string | null }[] =
      await rpc('inv_devoluciones_pendientes', { p_cuenta: c.slug, p_dias: c.dias_revision, p_limite: DEVOLUCIONES_POR_PASADA });
    const filas: unknown[] = [];
    for (const p of pendientes ?? []) {
      try {
        const rem = await mcp.tool<{ data?: Fila[] }>('consultar_recurso', { recurso: 'remision_v', por_pagina: 1, filtros: { sucursal: p.sucursal, id: p.id } });
        const x = rem.data?.[0];
        // Sin remisión: se reintenta en la próxima revisión. Anulada: el inventario ya volvió. Con devolución: registrada.
        const registrada = !x ? null : String(x.vigente) === '0' || num(x.devolucion) > 0;
        const articulos = ((x?.lista_detalles ?? []) as Fila[])
          .map((d) => ({ articulo: num(d.articulo), cantidad: num(d.cantidad) }))
          .filter((d) => d.articulo > 0 && d.cantidad > 0);
        filas.push({ sucursal: p.sucursal, id: p.id, guia: p.guia, fecha: p.fecha, registrada, articulos });
      } catch (e) {
        r.devoluciones_error = (e as Error).message;
      }
    }
    if (filas.length) await rpc('inv_guardar_devoluciones', { p_cuenta: c.slug, p_filas: filas });
    r.devoluciones = filas.length;
  } catch (e) {
    r.devoluciones = { error: (e as Error).message };
  }
  return r;
}

async function cuenta(c: Cuenta, key: string, parte: string | null) {
  const t0 = Date.now();
  const r: Record<string, unknown> = {};
  let articulos: number | null = null;
  try {
    const mcp = new Mcp(key);
    await mcp.iniciar();
    if (parte !== 'movimientos') {
      const s = await stock(c, mcp);
      articulos = s.articulos;
      r.stock = s;
    }
    if (parte !== 'stock') r.movimientos = await movimientos(c, mcp);
    await rpc('inv_marcar_sync', { p_cuenta: c.slug, p_ok: true, p_error: null, p_articulos: articulos, p_ms: Date.now() - t0 });
  } catch (e) {
    r.error = (e as Error).message;
    await rpc('inv_marcar_sync', { p_cuenta: c.slug, p_ok: false, p_error: r.error, p_articulos: articulos, p_ms: Date.now() - t0 }).catch(() => {});
  }
  return r;
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json(405, { ok: false, mensaje: 'Solo POST' });
  const token = req.headers.get('x-sync-token') || '';
  if (!token || !(await rpc('effi_check_sync_token', { p_token: token }))) return json(401, { ok: false, mensaje: 'Token inválido' });
  const parte = new URL(req.url).searchParams.get('parte');
  if (parte && parte !== 'stock' && parte !== 'movimientos') return json(400, { ok: false, mensaje: 'parte debe ser stock o movimientos' });
  try {
    const keys: { slug: string; api_key: string }[] = await rpc('effi_get_api_keys', {});
    const cuentas: Cuenta[] = await rpc('inv_cuentas', {});
    const resumen: Record<string, unknown> = {};
    await Promise.all((cuentas ?? []).map(async (c) => {
      const key = keys.find((k) => k.slug === c.slug)?.api_key;
      resumen[c.slug] = key ? await cuenta(c, key, parte) : 'sin API key en el Vault (scripts/push-effi-keys.mjs)';
    }));
    return json(200, { ok: true, parte: parte ?? 'todo', resumen });
  } catch (e) {
    return json(500, { ok: false, mensaje: String((e as Error).message ?? e).slice(0, 300) });
  }
});
