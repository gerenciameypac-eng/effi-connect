"use client";

import { useMemo, useState } from "react";
import { entero, fechaHora, haceCuanto } from "@/lib/formato";
import { Panel, TablaScroll } from "./ui";

// 📦 Tablero de inventario de una empresa (inv_panel). Todo se calcula en SQL: aquí solo se cuenta, se filtra y se explica.
// Semáforo: rojo = en cero, naranja = poco inventario, azul = poco movimiento (sin ventas o rotación lenta), verde = normal.
// Los motivos son avisos para bodega y empaque; cada uno dice qué revisar. Los umbrales se muestran pero no se editan aquí.

export type Estado = "cero" | "bajo" | "quieto" | "lento" | "ok";
export type Motivo = "negativo" | "cero_con_ventas" | "devolucion" | "orden_compra" | "ajuste" | "alto_sin_venta";
export type BodegaStock = { bodega: number; nombre: string; stock: number };
export type ArticuloInv = {
  id: number; ref: string | null; nombre: string; cat: string | null; marca: string | null;
  stock: number; min: number; opt: number; oc: number; costo: number; bodegas: BodegaStock[];
  v7: number; vv: number; vm: number; aj: number; ajn: number; ajr: string | null; dev: number; devg: number;
  cob: number | null; estado: Estado; motivos: Motivo[];
};
export type AjustesInv = {
  dias_ventas: number; dias_cobertura_min: number; dias_sin_movimiento: number; dias_lento: number; dias_revision: number;
  min_vendidas_cero: number; stock_alto_sin_venta: number; min_unidades_ajuste: number; fuente_ventas: string;
  excluir_ids: number[]; excluir_referencias: string[]; excluir_categorias: string[]; notas: string | null; actualizado_en: string;
};
export type DevolucionInv = { guia: string | null; sucursal: number; id: number; fecha: string | null; articulos: { id: number; nombre: string; cantidad: number }[] };
export type DatosInventario = {
  ajustes: AjustesInv | null;
  sync: { ultimo_ok: string | null; ultimo_intento: string | null; error: string | null; articulos: number | null; ventanas: Record<string, string> | null } | null;
  articulos: ArticuloInv[];
  devoluciones: DevolucionInv[];
  excluidos: number;
};

const COLOR: Record<Estado, string> = { cero: "var(--red)", bajo: "var(--amber)", quieto: "var(--cyan)", lento: "var(--blue-2)", ok: "var(--green)" };
const NOMBRE: Record<Estado, string> = { cero: "En cero", bajo: "Poco inventario", quieto: "Sin movimiento", lento: "Rotación lenta", ok: "Normal" };
const ORDEN_ESTADOS: Estado[] = ["cero", "bajo", "quieto", "lento", "ok"];
// Orden de importancia de los avisos para bodega.
const MOTIVOS: { id: Motivo; titulo: string; accion: string }[] = [
  { id: "negativo", titulo: "Stock negativo", accion: "Falta cargar una entrada en Effi (compra, devolución o ajuste). Contar en bodega y cuadrar." },
  { id: "devolucion", titulo: "Volvió en guías devueltas y no se reingresó", accion: "Registrar la devolución de la remisión en Effi para que el producto vuelva al inventario." },
  { id: "cero_con_ventas", titulo: "Se vende y figura en cero", accion: "Revisar en bodega si hay unidades físicas sin cargar o si se está vendiendo sin stock." },
  { id: "orden_compra", titulo: "En cero o bajo con unidades en órdenes de compra", accion: "Verificar si la mercancía ya llegó y falta cargar la remisión o factura de compra." },
  { id: "ajuste", titulo: "Salidas por ajustes manuales", accion: "Confirmar con bodega el motivo de los ajustes (daño, pérdida, conteo)." },
  { id: "alto_sin_venta", titulo: "Mucho stock sin ventas", accion: "Confirmar el conteo: puede haber una compra, remisión o ajuste cargado de más." },
];

const und = (v: number) => `${entero(v)} und.`;
const diasTxt = (v: number | null) => (v == null ? "—" : v >= 999 ? "999+ d" : `${Math.round(v)} d`);
const diario = (a: ArticuloInv, aj: AjustesInv) => (a.vv > 0 ? a.vv / aj.dias_ventas : 0);
const pocoMovimiento = (a: ArticuloInv) => a.estado === "quieto" || a.estado === "lento";

// Texto de cada aviso con las cifras del artículo.
function detalleMotivo(m: Motivo, a: ArticuloInv, aj: AjustesInv): string {
  switch (m) {
    case "negativo": return `Stock ${entero(a.stock)} en Effi.`;
    case "devolucion": return `${und(a.dev)} en ${a.devg} guía${a.devg === 1 ? "" : "s"} devuelta${a.devg === 1 ? "" : "s"} sin devolución registrada.`;
    case "cero_con_ventas": return `${und(a.vv)} vendidas en ${aj.dias_ventas} días (${und(a.v7)} en 7 días) y stock ${entero(a.stock)}.`;
    case "orden_compra": return `${und(a.oc)} en órdenes de compra; stock ${entero(a.stock)}.`;
    case "ajuste": return `${und(a.aj)} salieron en ${a.ajn} ajuste${a.ajn === 1 ? "" : "s"} en ${aj.dias_revision} días${a.ajr ? ` (${a.ajr})` : ""}.`;
    case "alto_sin_venta": return `${und(a.stock)} y ninguna venta en ${aj.dias_sin_movimiento} días.`;
  }
}

function Tarjeta({ titulo, valor, sub, color, activo, onClick }: { titulo: string; valor: string; sub?: string; color: string; activo: boolean; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-pressed={activo}
      className={`card p-4 border-t-2 text-left transition-shadow ${activo ? "ring-2 ring-blue/40" : "hover:ring-1 hover:ring-line"}`} style={{ borderTopColor: color }}>
      <div className="text-[11px] uppercase tracking-widest font-mono text-muted">{titulo}</div>
      <div className="num text-2xl font-semibold mt-1" style={{ color }}>{valor}</div>
      {sub && <div className="mt-1 text-[11px] text-muted">{sub}</div>}
    </button>
  );
}

function ChipEstado({ e }: { e: Estado }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-xs font-semibold" style={{ color: COLOR[e] }}>
      <span className="inline-block size-2 rounded-full" style={{ background: COLOR[e] }} aria-hidden />{NOMBRE[e]}
    </span>
  );
}

type Filtro = Estado | "poco_mov" | "revisar" | null;
type Orden = "prioridad" | "stock" | "vendidos" | "nombre";

export function TableroInventario({ cuenta, datos }: { cuenta: string; datos: DatosInventario }) {
  const aj = datos.ajustes;
  const arts = datos.articulos;
  const [filtro, setFiltro] = useState<Filtro>(null);
  const [texto, setTexto] = useState("");
  const [bodega, setBodega] = useState<string>("");
  const [orden, setOrden] = useState<Orden>("prioridad");
  const [abierto, setAbierto] = useState<number | null>(null);
  const [mostrar, setMostrar] = useState(60);
  const [verTodo, setVerTodo] = useState<Record<string, boolean>>({});

  const conteo = useMemo(() => {
    const c: Record<Estado, number> = { cero: 0, bajo: 0, quieto: 0, lento: 0, ok: 0 };
    let unidades = 0, ceroVende = 0, revisar = 0;
    for (const a of arts) {
      c[a.estado]++;
      unidades += Math.max(0, a.stock);
      if (a.motivos.includes("cero_con_ventas")) ceroVende++;
      if (a.motivos.length) revisar++;
    }
    return { ...c, unidades, ceroVende, revisar };
  }, [arts]);

  const bodegas = useMemo(() => {
    const m = new Map<string, { unidades: number; conStock: number }>();
    for (const a of arts) for (const b of a.bodegas) {
      const x = m.get(b.nombre) ?? { unidades: 0, conStock: 0 };
      x.unidades += Math.max(0, b.stock);
      if (b.stock > 0) x.conStock++;
      m.set(b.nombre, x);
    }
    return [...m.entries()].map(([nombre, v]) => ({ nombre, ...v })).sort((a, b) => b.unidades - a.unidades);
  }, [arts]);

  const categorias = useMemo(() => {
    const m = new Map<string, Record<Estado, number>>();
    for (const a of arts) {
      const k = a.cat || "Sin categoría";
      const x = m.get(k) ?? { cero: 0, bajo: 0, quieto: 0, lento: 0, ok: 0 };
      x[a.estado]++;
      m.set(k, x);
    }
    return [...m.entries()].map(([nombre, c]) => ({ nombre, c, total: ORDEN_ESTADOS.reduce((s, e) => s + c[e], 0) })).sort((a, b) => b.total - a.total);
  }, [arts]);

  const avisos = useMemo(() => MOTIVOS.map((m) => ({
    ...m,
    filas: arts.filter((a) => a.motivos.includes(m.id)).sort((a, b) => (m.id === "alto_sin_venta" ? b.stock - a.stock : b.vv - a.vv || b.dev - a.dev || b.aj - a.aj)),
  })).filter((m) => m.filas.length > 0), [arts]);

  const porAgotarse = useMemo(() => arts.filter((a) => a.estado === "bajo")
    .sort((a, b) => (a.cob ?? 0) - (b.cob ?? 0) || b.vv - a.vv).slice(0, 15), [arts]);
  const quietos = useMemo(() => arts.filter(pocoMovimiento).sort((a, b) => b.stock - a.stock).slice(0, 15), [arts]);

  const lista = useMemo(() => {
    const q = texto.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rango = (a: ArticuloInv) => (a.motivos.length ? 0 : 1) * 10 + ORDEN_ESTADOS.indexOf(a.estado);
    return arts.filter((a) => {
      if (filtro === "revisar" && !a.motivos.length) return false;
      if (filtro === "poco_mov" && !pocoMovimiento(a)) return false;
      if (filtro && filtro !== "revisar" && filtro !== "poco_mov" && a.estado !== filtro) return false;
      if (bodega && !a.bodegas.some((b) => b.nombre === bodega && b.stock !== 0)) return false;
      if (!q.length) return true;
      const t = `${a.nombre} ${a.ref ?? ""} ${a.cat ?? ""} ${a.marca ?? ""} ${a.id}`.toLowerCase();
      return q.every((p) => t.includes(p));
    }).sort((a, b) => {
      if (orden === "stock") return b.stock - a.stock;
      if (orden === "vendidos") return b.vv - a.vv;
      if (orden === "nombre") return a.nombre.localeCompare(b.nombre, "es");
      return rango(a) - rango(b) || b.vv - a.vv;
    });
  }, [arts, texto, filtro, bodega, orden]);

  const elegir = (f: Filtro) => {
    setFiltro((x) => (x === f ? null : f));
    setMostrar(60);
    document.getElementById("buscar-articulo")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // Lista para bodega en CSV (separador ; para Excel en español).
  const descargar = () => {
    if (!aj) return;
    const celda = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const filas = [["Prioridad", "Aviso", "Artículo", "Referencia", "Categoría", "Stock", "Por bodega", "Detalle", "Qué hacer"]];
    avisos.forEach((m, i) => m.filas.forEach((a) => filas.push([
      String(i + 1), m.titulo, a.nombre, a.ref ?? "", a.cat ?? "", String(a.stock),
      a.bodegas.map((b) => `${b.nombre}: ${b.stock}`).join(" | "), detalleMotivo(m.id, a, aj), m.accion,
    ])));
    const csv = "﻿" + filas.map((f) => f.map(celda).join(";")).join("\r\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `revision-bodega-${cuenta}-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (!aj) return null;
  const nombresBodega = bodegas.map((b) => b.nombre);
  const topBodega = Math.max(1, ...bodegas.map((b) => b.unidades));

  return (
    <div className="space-y-6">
      {datos.sync?.error && (
        <div className="card border-red/40 p-3 text-xs text-red">La última actualización desde Effi falló ({fechaHora(datos.sync.ultimo_intento)}): {datos.sync.error}</div>
      )}

      {/* Semáforo */}
      <section className="grid gap-3 grid-cols-2 md:grid-cols-3 xl:grid-cols-6">
        <Tarjeta titulo="Artículos" valor={entero(arts.length)} sub={`${und(conteo.unidades)} en bodegas`} color="var(--text)" activo={filtro === null} onClick={() => elegir(null)} />
        <Tarjeta titulo="🔴 En cero" valor={entero(conteo.cero)} sub={conteo.ceroVende ? `${entero(conteo.ceroVende)} se están vendiendo` : "Ninguno con ventas recientes"} color={COLOR.cero} activo={filtro === "cero"} onClick={() => elegir("cero")} />
        <Tarjeta titulo="🟠 Poco inventario" valor={entero(conteo.bajo)} sub={`Bajo el mínimo de Effi o < ${aj.dias_cobertura_min} días de venta`} color={COLOR.bajo} activo={filtro === "bajo"} onClick={() => elegir("bajo")} />
        <Tarjeta titulo="🔵 Poco movimiento" valor={entero(conteo.quieto + conteo.lento)} sub={`${entero(conteo.quieto)} sin ventas en ${aj.dias_sin_movimiento} d · ${entero(conteo.lento)} lentos`} color={COLOR.quieto} activo={filtro === "poco_mov"} onClick={() => elegir("poco_mov")} />
        <Tarjeta titulo="🟢 Normal" valor={entero(conteo.ok)} color={COLOR.ok} activo={filtro === "ok"} onClick={() => elegir("ok")} />
        <Tarjeta titulo="⚠️ Revisar en bodega" valor={entero(conteo.revisar)} sub="Artículos con algún aviso" color="var(--red)" activo={filtro === "revisar"} onClick={() => elegir("revisar")} />
      </section>

      <div className="grid gap-3 lg:grid-cols-3">
        <Panel titulo="Semáforo por categoría" detalle="Cuántos artículos de cada categoría están en cada estado" className="lg:col-span-2">
          <div className="space-y-3">
            {categorias.map((g) => (
              <div key={g.nombre} className="text-xs">
                <div className="flex justify-between gap-3"><span className="truncate font-semibold" title={g.nombre}>{g.nombre}</span><span className="num text-muted">{entero(g.total)}</span></div>
                <div className="mt-1 flex h-3 overflow-hidden rounded-full bg-tint/5">
                  {ORDEN_ESTADOS.filter((e) => g.c[e] > 0).map((e) => (
                    <div key={e} style={{ width: `${(g.c[e] / g.total) * 100}%`, background: COLOR[e] }} title={`${NOMBRE[e]}: ${entero(g.c[e])}`} />
                  ))}
                </div>
              </div>
            ))}
            <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">{ORDEN_ESTADOS.map((e) => <ChipEstado key={e} e={e} />)}</div>
          </div>
        </Panel>
        <Panel titulo="Stock por bodega" detalle="Unidades y artículos con existencias">
          {bodegas.length ? (
            <div className="space-y-3">
              {bodegas.map((b) => (
                <button key={b.nombre} type="button" onClick={() => { setBodega((x) => (x === b.nombre ? "" : b.nombre)); setMostrar(60); }}
                  className={`block w-full rounded-lg p-1 text-left text-xs ${bodega === b.nombre ? "bg-blue/10" : "hover:bg-tint/5"}`}>
                  <div className="flex justify-between gap-3"><span className="truncate font-semibold">{b.nombre}</span><span className="num">{und(b.unidades)}</span></div>
                  <div className="mt-1 h-2 rounded-full bg-tint/5 overflow-hidden"><div className="h-full rounded-full" style={{ width: `${(b.unidades / topBodega) * 100}%`, background: "var(--blue-2)" }} /></div>
                  <div className="mt-1 text-[11px] text-muted">{entero(b.conStock)} artículos con stock</div>
                </button>
              ))}
            </div>
          ) : <p className="text-sm text-muted">Effi no trajo stock por bodega.</p>}
        </Panel>
      </div>

      {/* Avisos para bodega y empaque */}
      <Panel titulo="🧰 Para bodega y empaque" detalle={`Artículos raros que conviene revisar físicamente. Ventas de los últimos ${aj.dias_ventas} días; ajustes y devoluciones de los últimos ${aj.dias_revision}.`}
        accion={avisos.length ? <button type="button" onClick={descargar} className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-xs font-semibold hover:bg-tint/5">Descargar lista (CSV)</button> : undefined}>
        {avisos.length ? (
          <div className="space-y-5">
            {avisos.map((m) => {
              const todas = verTodo[m.id] ?? false;
              const filas = todas ? m.filas : m.filas.slice(0, 8);
              return (
                <div key={m.id}>
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <h3 className="font-semibold text-sm">{m.titulo}</h3>
                    <span className="num text-xs text-muted">{entero(m.filas.length)}</span>
                  </div>
                  <p className="text-xs text-muted mt-0.5">👉 {m.accion}</p>
                  <ul className="mt-2 divide-y divide-line rounded-lg border border-line">
                    {filas.map((a) => (
                      <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 px-3 py-2 text-xs">
                        <span className="min-w-0"><b className="font-semibold">{a.nombre}</b>{a.ref ? <span className="text-muted"> · {a.ref}</span> : null}</span>
                        <span className="text-muted">{detalleMotivo(m.id, a, aj)}</span>
                      </li>
                    ))}
                  </ul>
                  {m.filas.length > 8 && (
                    <button type="button" className="mt-1 text-xs font-semibold text-blue-2 hover:underline" onClick={() => setVerTodo((v) => ({ ...v, [m.id]: !todas }))}>
                      {todas ? "Ver menos" : `Ver los ${entero(m.filas.length)}`}
                    </button>
                  )}
                </div>
              );
            })}
            {datos.devoluciones.length > 0 && (
              <div>
                <h3 className="font-semibold text-sm">Guías devueltas sin devolución registrada en Effi <span className="num text-xs font-normal text-muted">{entero(datos.devoluciones.length)}</span></h3>
                <p className="text-xs text-muted mt-0.5">👉 El paquete volvió pero su remisión no tiene devolución: al registrarla, el producto vuelve al inventario.</p>
                <TablaScroll>
                  <thead><tr><th>Guía</th><th>Remisión</th><th>Devuelta</th><th>Qué volvió</th></tr></thead>
                  <tbody>
                    {datos.devoluciones.map((d) => (
                      <tr key={`${d.sucursal}-${d.id}`}>
                        <td className="num">{d.guia ?? "—"}</td>
                        <td className="num">{d.sucursal}-{d.id}</td>
                        <td className="text-muted">{fechaHora(d.fecha)}</td>
                        <td>{d.articulos.map((x) => `${entero(x.cantidad)} × ${x.nombre}`).join(" · ")}</td>
                      </tr>
                    ))}
                  </tbody>
                </TablaScroll>
              </div>
            )}
          </div>
        ) : <p className="text-sm text-muted">Nada raro por ahora: ningún artículo cumple las reglas de revisión.</p>}
      </Panel>

      <div className="grid gap-3 lg:grid-cols-2">
        <Panel titulo="🟠 Por agotarse" detalle={`Bajo el stock mínimo de Effi o con menos de ${aj.dias_cobertura_min} días de venta. Ordenado por días que alcanzan.`}>
          {porAgotarse.length ? (
            <TablaScroll>
              <thead><tr><th>Artículo</th><th className="text-right">Stock</th><th className="text-right">Mínimo</th><th className="text-right">Venta/día</th><th className="text-right">Alcanza</th><th className="text-right">En OC</th></tr></thead>
              <tbody>
                {porAgotarse.map((a) => (
                  <tr key={a.id}>
                    <td className="max-w-[16rem] truncate" title={a.nombre}>{a.nombre}</td>
                    <td className="text-right num">{entero(a.stock)}</td>
                    <td className="text-right num text-muted">{a.min > 0 ? entero(a.min) : "—"}</td>
                    <td className="text-right num">{diario(a, aj).toFixed(1).replace(".", ",")}</td>
                    <td className="text-right num font-semibold" style={{ color: COLOR.bajo }}>{diasTxt(a.cob)}</td>
                    <td className="text-right num text-muted">{a.oc > 0 ? entero(a.oc) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </TablaScroll>
          ) : <p className="text-sm text-muted">Ningún artículo con poco inventario.</p>}
        </Panel>
        <Panel titulo="🔵 Poco movimiento" detalle={`Con stock y sin ventas en ${aj.dias_sin_movimiento} días, o con stock para más de ${aj.dias_lento} días. Ordenado por stock.`}>
          {quietos.length ? (
            <TablaScroll>
              <thead><tr><th>Artículo</th><th className="text-right">Stock</th><th className="text-right">Vendidas {aj.dias_sin_movimiento} d</th><th className="text-right">Alcanza</th><th>Estado</th></tr></thead>
              <tbody>
                {quietos.map((a) => (
                  <tr key={a.id}>
                    <td className="max-w-[16rem] truncate" title={a.nombre}>{a.nombre}</td>
                    <td className="text-right num">{entero(a.stock)}</td>
                    <td className="text-right num">{entero(a.vm)}</td>
                    <td className="text-right num text-muted">{diasTxt(a.cob)}</td>
                    <td><ChipEstado e={a.estado} /></td>
                  </tr>
                ))}
              </tbody>
            </TablaScroll>
          ) : <p className="text-sm text-muted">Todo se está moviendo.</p>}
        </Panel>
      </div>

      {/* Buscador */}
      <section id="buscar-articulo" className="scroll-mt-4">
        <Panel titulo="🔎 Buscar artículo" detalle="Stock total y por bodega, ventas y estado. Toca una fila para ver el detalle y los avisos.">
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <input type="search" value={texto} onChange={(e) => { setTexto(e.target.value); setMostrar(60); }} placeholder="Nombre, referencia, categoría o id"
              className="min-w-0 flex-1 basis-56 rounded-lg border border-line bg-panel px-3 py-2 text-sm outline-none focus:border-blue-2" aria-label="Buscar artículo" />
            <select value={bodega} onChange={(e) => { setBodega(e.target.value); setMostrar(60); }} className="rounded-lg border border-line bg-panel px-2 py-2 text-xs" aria-label="Bodega">
              <option value="">Todas las bodegas</option>
              {nombresBodega.map((b) => <option key={b} value={b}>{b}</option>)}
            </select>
            <select value={orden} onChange={(e) => setOrden(e.target.value as Orden)} className="rounded-lg border border-line bg-panel px-2 py-2 text-xs" aria-label="Ordenar">
              <option value="prioridad">Primero lo que hay que revisar</option>
              <option value="vendidos">Más vendidos</option>
              <option value="stock">Más stock</option>
              <option value="nombre">Nombre</option>
            </select>
          </div>
          <div className="mb-3 flex flex-wrap gap-1.5 text-xs">
            {([[null, "Todos"], ["revisar", "⚠️ Revisar"], ["cero", NOMBRE.cero], ["bajo", NOMBRE.bajo], ["poco_mov", "Poco movimiento"], ["ok", NOMBRE.ok]] as [Filtro, string][]).map(([f, t]) => (
              <button key={String(f)} type="button" onClick={() => { setFiltro(f); setMostrar(60); }}
                className={`rounded-full border px-3 py-1 font-semibold ${filtro === f ? "border-blue/50 bg-blue/15 text-text" : "border-line text-muted hover:text-text"}`}>{t}</button>
            ))}
            <span className="ml-auto self-center text-muted">{entero(lista.length)} {lista.length === 1 ? "artículo" : "artículos"}</span>
          </div>
          {lista.length ? (
            <>
              <TablaScroll>
                <thead>
                  <tr>
                    <th>Artículo</th><th>Estado</th><th className="text-right">Stock</th>
                    {nombresBodega.map((b) => <th key={b} className="text-right">{b}</th>)}
                    <th className="text-right">Vendidas 7 d</th><th className="text-right">Vendidas {aj.dias_ventas} d</th><th className="text-right">Alcanza</th>
                  </tr>
                </thead>
                <tbody>
                  {lista.slice(0, mostrar).map((a) => {
                    const abiertoAhora = abierto === a.id;
                    return [
                      <tr key={a.id} onClick={() => setAbierto(abiertoAhora ? null : a.id)} className="cursor-pointer" aria-expanded={abiertoAhora}>
                        <td className="max-w-[18rem]">
                          <div className="truncate font-semibold" title={a.nombre}>{a.motivos.length ? "⚠️ " : ""}{a.nombre}</div>
                          <div className="truncate text-[11px] text-muted">{[a.ref, a.cat].filter(Boolean).join(" · ") || `id ${a.id}`}</div>
                        </td>
                        <td><ChipEstado e={a.estado} /></td>
                        <td className="text-right num font-semibold" style={{ color: a.stock <= 0 ? COLOR.cero : undefined }}>{entero(a.stock)}</td>
                        {nombresBodega.map((b) => {
                          const s = a.bodegas.find((x) => x.nombre === b)?.stock;
                          return <td key={b} className="text-right num text-muted">{s == null ? "—" : entero(s)}</td>;
                        })}
                        <td className="text-right num">{entero(a.v7)}</td>
                        <td className="text-right num">{entero(a.vv)}</td>
                        <td className="text-right num text-muted">{diasTxt(a.cob)}</td>
                      </tr>,
                      abiertoAhora ? (
                        <tr key={`${a.id}-detalle`}>
                          <td colSpan={6 + nombresBodega.length} className="bg-tint/[0.03] text-xs whitespace-normal">
                            <div className="grid gap-2 py-1 sm:grid-cols-2">
                              <div className="space-y-0.5">
                                <div><span className="text-muted">Id Effi:</span> <span className="num">{a.id}</span>{a.marca ? <> · <span className="text-muted">Marca:</span> {a.marca}</> : null}</div>
                                <div><span className="text-muted">Stock mínimo en Effi:</span> {a.min > 0 ? entero(a.min) : "sin definir"} · <span className="text-muted">Óptimo:</span> {a.opt > 0 ? entero(a.opt) : "sin definir"}</div>
                                <div><span className="text-muted">En órdenes de compra:</span> {entero(a.oc)} · <span className="text-muted">Vendidas en {aj.dias_sin_movimiento} d:</span> {entero(a.vm)}</div>
                                <div><span className="text-muted">Venta diaria:</span> {diario(a, aj).toFixed(2).replace(".", ",")} und. · <span className="text-muted">Alcanza:</span> {diasTxt(a.cob)}</div>
                              </div>
                              <div>
                                {a.motivos.length ? (
                                  <ul className="space-y-1">
                                    {MOTIVOS.filter((m) => a.motivos.includes(m.id)).map((m) => (
                                      <li key={m.id}><b>⚠️ {m.titulo}:</b> {detalleMotivo(m.id, a, aj)} <span className="text-muted">{m.accion}</span></li>
                                    ))}
                                  </ul>
                                ) : <span className="text-muted">Sin avisos para bodega.</span>}
                              </div>
                            </div>
                          </td>
                        </tr>
                      ) : null,
                    ];
                  })}
                </tbody>
              </TablaScroll>
              {lista.length > mostrar && (
                <button type="button" onClick={() => setMostrar((n) => n + 100)} className="mt-3 w-full rounded-lg border border-line py-2 text-xs font-semibold hover:bg-tint/5">
                  Mostrar más ({entero(lista.length - mostrar)} restantes)
                </button>
              )}
            </>
          ) : <p className="text-sm text-muted">Ningún artículo con ese filtro.</p>}
        </Panel>
      </section>

      {/* Ajustes: solo lectura */}
      <Panel titulo="⚙️ Reglas del semáforo" detalle={`Solo lectura. Se cambian en Effi (stock mínimo de cada artículo) o pidiéndoselo a Claude. Última modificación ${haceCuanto(aj.actualizado_en)}.`}>
        <ul className="grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
          <li><b>Poco inventario:</b> stock en o bajo el mínimo de Effi; si el artículo no tiene mínimo, le quedan menos de {aj.dias_cobertura_min} días de venta.</li>
          <li><b>Venta diaria:</b> unidades vendidas en los últimos {aj.dias_ventas} días ÷ {aj.dias_ventas} ({aj.fuente_ventas === "remisiones" ? "remisiones de venta" : aj.fuente_ventas === "facturas" ? "facturas de venta" : "remisiones y facturas de venta"}).</li>
          <li><b>Sin movimiento:</b> con stock y ninguna venta en {aj.dias_sin_movimiento} días.</li>
          <li><b>Rotación lenta:</b> el stock alcanza para más de {aj.dias_lento} días.</li>
          <li><b>En cero que se vende:</b> {entero(aj.min_vendidas_cero)} o más unidades vendidas en {aj.dias_ventas} días.</li>
          <li><b>Mucho stock sin ventas:</b> {entero(aj.stock_alto_sin_venta)} o más unidades y ninguna venta en {aj.dias_sin_movimiento} días.</li>
          <li><b>Ajustes:</b> {entero(aj.min_unidades_ajuste)} o más unidades salidas por ajustes en {aj.dias_revision} días.</li>
          <li><b>Excluidos:</b> {entero(datos.excluidos)} artículos{aj.excluir_categorias.length ? ` (categorías: ${aj.excluir_categorias.join(", ")})` : ""}; además servicios y artículos sin control de stock.</li>
        </ul>
        {aj.notas ? <p className="mt-3 text-xs text-muted">📝 {aj.notas}</p> : null}
      </Panel>
    </div>
  );
}
