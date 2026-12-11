import Link from "next/link";
import { createClient, exigirModulo } from "@/lib/supabase/server";
import { infoCuenta, ordenCuenta } from "@/lib/paises";
import { haceCuanto } from "@/lib/formato";
import { TableroInventario, type DatosInventario } from "@/components/tablero-inventario";

// 📦 Inventario: el stock de cada artículo en vivo (por bodega), con semáforo y avisos para bodega y empaque. Una empresa a
// la vez. Los datos llegan de Effi cada 10 min (stock) y cada 30 min (ventas, ajustes y guías devueltas): función inventario.
// Los umbrales viven en inv_ajustes y aquí solo se muestran: no se cambian desde el tablero.
export default async function InventarioPage({ searchParams }: PageProps<"/inventario">) {
  await exigirModulo("inventario");
  const sp = await searchParams;
  const supabase = await createClient();
  const [{ data: visibles }, { data: activas }] = await Promise.all([
    supabase.rpc("app_cuentas_visibles_en", { p_modulos: ["inventario"] }),
    supabase.from("effi_accounts").select("slug").eq("activa", true),
  ]);
  const conModulo = new Set((visibles ?? []) as string[]);
  const cuentas = (activas ?? []).map((c) => c.slug as string).filter((s) => conModulo.has(s)).sort((a, b) => ordenCuenta(a) - ordenCuenta(b));
  const cuenta = typeof sp.c === "string" && cuentas.includes(sp.c) ? sp.c : cuentas[0];
  const { data } = cuenta ? await supabase.rpc("inv_panel", { p_cuenta: cuenta }) : { data: null };
  const datos = (data ?? null) as DatosInventario | null;
  const sync = datos?.sync ?? null;
  const chip = (on: boolean) => `rounded-full border px-3 py-1.5 text-xs font-semibold transition-colors ${on ? "border-blue/50 bg-blue/15 text-text" : "border-line text-muted hover:text-text"}`;

  return (
    <div className="pt-8 space-y-4">
      <div>
        <h1 className="font-display text-3xl sm:text-4xl font-semibold tracking-tight">📦 Inventario en vivo</h1>
        <p className="text-sm text-muted mt-1.5">
          Stock de Effi por bodega con semáforo y avisos para bodega y empaque. El stock se actualiza cada 10 min y las ventas cada 30 min
          {sync?.ultimo_ok ? ` · última ${haceCuanto(sync.ultimo_ok)}` : ""}.
        </p>
      </div>
      {cuentas.length > 1 && (
        <div className="flex flex-wrap items-center gap-2">
          {cuentas.map((c) => (
            <Link key={c} href={`/inventario?c=${c}`} className={chip(c === cuenta)}>{infoCuenta(c).bandera} {infoCuenta(c).nombre}</Link>
          ))}
        </div>
      )}
      {!cuenta ? (
        <div className="card p-10 text-center text-sm text-muted">No tienes empresas con el módulo de Inventario.</div>
      ) : !datos || !datos.articulos?.length ? (
        <div className="card p-10 text-center text-sm text-muted">
          Todavía no hay artículos de esta empresa: llegan de Effi en la próxima actualización (cada 10 min).
          {sync?.error ? <span className="block mt-2 text-red">Último error al traerlos: {sync.error}</span> : null}
        </div>
      ) : (
        <TableroInventario cuenta={cuenta} datos={datos} />
      )}
    </div>
  );
}
