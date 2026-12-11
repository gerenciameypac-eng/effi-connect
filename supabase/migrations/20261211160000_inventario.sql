-- 📦 Inventario: stock en vivo de cada artículo (por bodega) con semáforo y recomendaciones para bodega.
--
-- De dónde sale cada dato (función inventario con la API key de cada empresa por el MCP de Effi; el stock cada 10 min,
-- ventas, ajustes y devoluciones cada 30 min):
--   * inv_articulos: el catálogo de artículos con su stock por bodega, stock mínimo/óptimo y unidades en órdenes de compra
--     (recurso articulo), más las unidades vendidas en tres ventanas (factura_v y remision_v agrupadas por artículo) y las
--     salidas por ajustes de inventario (bloque inventario de indicadores, lista rotacion_ajustes).
--   * inv_devoluciones: guías devueltas (effi_guias en estado DEVOLUCION) cuya remisión de venta no tiene la devolución
--     registrada en Effi: el producto volvió a bodega pero no se reingresó al inventario.
--
-- Los ajustes (umbrales, ventanas y exclusiones) viven en inv_ajustes, una fila por cuenta. El panel SOLO los lee: no hay
-- política de escritura para los usuarios, así nadie los mueve por error desde el tablero. Se cambian desde el SQL Editor
-- (o por el conector de Supabase), por ejemplo:
--   update public.inv_ajustes set dias_cobertura_min = 20, excluir_referencias = array['REF1'] where cuenta = '<slug>';

create table public.inv_ajustes (
  cuenta text primary key references public.effi_accounts (slug),
  -- Ventana (días) para el promedio de venta diaria y los días de cobertura.
  dias_ventas int not null default 30 check (dias_ventas between 7 and 365),
  -- "Poco inventario" para artículos sin stock mínimo en Effi: quedan menos de estos días de venta.
  dias_cobertura_min int not null default 15 check (dias_cobertura_min between 1 and 365),
  -- "Sin movimiento": con stock y sin ninguna venta en estos días.
  dias_sin_movimiento int not null default 90 check (dias_sin_movimiento between 7 and 365),
  -- "Rotación lenta": el stock alcanza para más de estos días de venta.
  dias_lento int not null default 180 check (dias_lento between 15 and 3650),
  -- Ventana de las revisiones de bodega (ajustes de inventario y guías devueltas).
  dias_revision int not null default 30 check (dias_revision between 1 and 120),
  -- Unidades vendidas en dias_ventas para que un artículo en cero sea una alerta de bodega.
  min_vendidas_cero numeric not null default 1 check (min_vendidas_cero > 0),
  -- Stock alto sin ventas en dias_sin_movimiento: revisar el conteo.
  stock_alto_sin_venta numeric not null default 50 check (stock_alto_sin_venta > 0),
  -- Unidades que salieron por ajustes en dias_revision para avisar a bodega.
  min_unidades_ajuste numeric not null default 5 check (min_unidades_ajuste > 0),
  -- Qué documentos cuentan como venta. Si las facturas se crean desde remisiones, sumar ambas cuenta dos veces esas unidades.
  fuente_ventas text not null default 'remisiones_y_facturas' check (fuente_ventas in ('remisiones_y_facturas', 'remisiones', 'facturas')),
  -- Artículos que no son inventario físico (servicios, uso interno…): por id de Effi, referencia o categoría.
  excluir_ids bigint[] not null default '{}',
  excluir_referencias text[] not null default '{}',
  excluir_categorias text[] not null default '{}',
  notas text,
  actualizado_en timestamptz not null default now()
);
alter table public.inv_ajustes enable row level security;
create policy inv_ajustes_leer on public.inv_ajustes for select to authenticated
  using (cuenta = any ((select public.app_cuentas_visibles_en(array['inventario']))::text[]));

create function public.inv_ajustes_tocar() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.actualizado_en := now();
  return new;
end $$;
create trigger inv_ajustes_tocar before update on public.inv_ajustes for each row execute function public.inv_ajustes_tocar();

create table public.inv_articulos (
  cuenta text not null references public.effi_accounts (slug),
  id bigint not null,
  referencia text,
  nombre text not null,
  categoria text,
  marca text,
  t_articulo int,
  gestion_stock int,
  stock numeric not null default 0,
  stock_minimo numeric not null default 0,
  stock_optimo numeric not null default 0,
  stock_orden_c numeric not null default 0,
  costo numeric not null default 0,
  bodegas jsonb not null default '[]',            -- [{bodega, nombre, stock}]
  foto text,
  vendidas_7 numeric not null default 0,          -- unidades vendidas en los últimos 7 días
  vendidas_ventana numeric not null default 0,    -- … en inv_ajustes.dias_ventas
  vendidas_movimiento numeric not null default 0, -- … en inv_ajustes.dias_sin_movimiento
  ajuste_salidas numeric not null default 0,      -- unidades que salieron por ajustes en dias_revision
  ajustes int not null default 0,
  ajuste_responsable text,
  visto_en timestamptz not null default now(),
  primary key (cuenta, id)
);
alter table public.inv_articulos enable row level security;

create table public.inv_devoluciones (
  cuenta text not null references public.effi_accounts (slug),
  sucursal int not null,                          -- la remisión de venta de la guía
  id bigint not null,
  guia text,
  fecha timestamptz,                              -- cuándo quedó devuelta la guía
  devolucion_registrada boolean,                  -- null = todavía sin revisar en Effi
  articulos jsonb not null default '[]',          -- [{articulo, cantidad}] de la remisión
  revisado_en timestamptz,
  primary key (cuenta, sucursal, id)
);
alter table public.inv_devoluciones enable row level security;

create table public.inv_sync (
  cuenta text primary key references public.effi_accounts (slug),
  ultimo_ok timestamptz,
  ultimo_intento timestamptz,
  error text,
  articulos int,
  duracion_ms int,
  ventanas jsonb
);
alter table public.inv_sync enable row level security;

-- Toda cuenta (actual o nueva) tiene sus ajustes por defecto.
insert into public.inv_ajustes (cuenta) select slug from public.effi_accounts on conflict do nothing;
insert into public.inv_sync (cuenta) select slug from public.effi_accounts on conflict do nothing;
create function public.inv_alta_cuenta() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.inv_ajustes (cuenta) values (new.slug) on conflict do nothing;
  insert into public.inv_sync (cuenta) values (new.slug) on conflict do nothing;
  return new;
end $$;
create trigger effi_accounts_inv_alta after insert on public.effi_accounts for each row execute function public.inv_alta_cuenta();

-- ───────── Lo que usa la función inventario (solo servidor) ─────────

-- Cuentas activas con las ventanas que pide cada una.
create function public.inv_cuentas() returns table (slug text, tz_offset_min int, dias_ventas int, dias_sin_movimiento int, dias_revision int, fuente_ventas text)
language sql stable security definer set search_path = '' as $$
  select a.slug, a.tz_offset_min, j.dias_ventas, j.dias_sin_movimiento, j.dias_revision, j.fuente_ventas
  from public.effi_accounts a join public.inv_ajustes j on j.cuenta = a.slug
  where a.activa;
$$;

-- Una página de artículos (ya normalizada por la función). No toca las columnas de ventas ni ajustes.
create function public.inv_guardar_articulos(p_cuenta text, p_filas jsonb) returns int
language sql security definer set search_path = '' as $$
  with f as (
    select * from jsonb_to_recordset(p_filas) as x(
      id bigint, referencia text, nombre text, categoria text, marca text, t_articulo int, gestion_stock int,
      stock numeric, stock_minimo numeric, stock_optimo numeric, stock_orden_c numeric, costo numeric, bodegas jsonb, foto text)
  ), up as (
    insert into public.inv_articulos as a (cuenta, id, referencia, nombre, categoria, marca, t_articulo, gestion_stock, stock,
      stock_minimo, stock_optimo, stock_orden_c, costo, bodegas, foto, visto_en)
    select p_cuenta, f.id, f.referencia, coalesce(f.nombre, ''), f.categoria, f.marca, f.t_articulo, f.gestion_stock,
      coalesce(f.stock, 0), coalesce(f.stock_minimo, 0), coalesce(f.stock_optimo, 0), coalesce(f.stock_orden_c, 0),
      coalesce(f.costo, 0), coalesce(f.bodegas, '[]'::jsonb), f.foto, now()
    from f where f.id is not null
    on conflict (cuenta, id) do update set referencia = excluded.referencia, nombre = excluded.nombre, categoria = excluded.categoria,
      marca = excluded.marca, t_articulo = excluded.t_articulo, gestion_stock = excluded.gestion_stock, stock = excluded.stock,
      stock_minimo = excluded.stock_minimo, stock_optimo = excluded.stock_optimo, stock_orden_c = excluded.stock_orden_c,
      costo = excluded.costo, bodegas = excluded.bodegas, foto = excluded.foto, visto_en = excluded.visto_en
    returning 1
  )
  select count(*)::int from up;
$$;

-- Al terminar una pasada completa del catálogo: se borran los artículos que ya no vienen (anulados o eliminados).
create function public.inv_cerrar_articulos(p_cuenta text, p_inicio timestamptz) returns int
language sql security definer set search_path = '' as $$
  with d as (delete from public.inv_articulos where cuenta = p_cuenta and visto_en < p_inicio returning 1)
  select count(*)::int from d;
$$;

-- Ventas por artículo ([{id, v7, vventana, vmov}]) y salidas por ajustes ([{id, cantidad, ajustes, responsable}]).
-- Reemplaza las cifras anteriores: un artículo que no viene queda en 0. Un null (no se pudo consultar) deja lo que había.
create function public.inv_guardar_movimientos(p_cuenta text, p_ventas jsonb, p_ajustes jsonb, p_ventanas jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_ventas is not null then
    update public.inv_articulos a set
      vendidas_7 = coalesce(v.v7, 0), vendidas_ventana = coalesce(v.vventana, 0), vendidas_movimiento = coalesce(v.vmov, 0)
    from public.inv_articulos b
    left join jsonb_to_recordset(p_ventas) as v(id bigint, v7 numeric, vventana numeric, vmov numeric) on v.id = b.id
    where a.cuenta = p_cuenta and b.cuenta = a.cuenta and b.id = a.id;
    update public.inv_sync set ventanas = p_ventanas where cuenta = p_cuenta;
  end if;

  if p_ajustes is not null then
    update public.inv_articulos a set
      ajuste_salidas = coalesce(j.cantidad, 0), ajustes = coalesce(j.ajustes, 0), ajuste_responsable = j.responsable
    from public.inv_articulos b
    left join jsonb_to_recordset(p_ajustes) as j(id bigint, cantidad numeric, ajustes int, responsable text) on j.id = b.id
    where a.cuenta = p_cuenta and b.cuenta = a.cuenta and b.id = a.id;
  end if;
end $$;

-- Guías devueltas con remisión de venta (t_trans_ref 4) que hay que revisar en Effi: las nuevas y las que seguían sin
-- devolución registrada y no se revisan hace más de 2 horas.
create function public.inv_devoluciones_pendientes(p_cuenta text, p_dias int, p_limite int)
returns table (sucursal int, id bigint, guia text, fecha timestamptz)
language sql stable security definer set search_path = '' as $$
  select g.sucursal_ref, g.id_ref, max(g.guia), max(coalesce(g.fecha_estado_final, g.ultimo_cambio_estado, g.fecha_trans))
  from public.effi_guias g
  left join public.inv_devoluciones d on d.cuenta = g.cuenta and d.sucursal = g.sucursal_ref and d.id = g.id_ref
  where g.cuenta = p_cuenta and g.t_trans_ref = 4 and g.id_ref is not null and g.sucursal_ref is not null
    and g.vigente is not false
    and public.effi_estado_unificado(g.est_guia_efficommerce) = 'DEVOLUCION'
    and coalesce(g.fecha_estado_final, g.ultimo_cambio_estado, g.fecha_trans) >= now() - make_interval(days => p_dias)
    and (d.id is null or (d.devolucion_registrada is not true and coalesce(d.revisado_en, '-infinity') < now() - interval '2 hours'))
  group by g.sucursal_ref, g.id_ref, d.revisado_en
  order by d.revisado_en nulls first, 4 desc
  limit p_limite;
$$;

-- Resultado de revisar esas remisiones: [{sucursal, id, guia, fecha, registrada, articulos: [{articulo, cantidad}]}].
create function public.inv_guardar_devoluciones(p_cuenta text, p_filas jsonb) returns int
language sql security definer set search_path = '' as $$
  with f as (
    select * from jsonb_to_recordset(p_filas) as x(sucursal int, id bigint, guia text, fecha timestamptz, registrada boolean, articulos jsonb)
  ), up as (
    insert into public.inv_devoluciones as d (cuenta, sucursal, id, guia, fecha, devolucion_registrada, articulos, revisado_en)
    select p_cuenta, f.sucursal, f.id, f.guia, f.fecha, f.registrada, coalesce(f.articulos, '[]'::jsonb), now() from f
    on conflict (cuenta, sucursal, id) do update set guia = excluded.guia, fecha = excluded.fecha,
      devolucion_registrada = excluded.devolucion_registrada, articulos = excluded.articulos, revisado_en = excluded.revisado_en
    returning 1
  ), viejas as (
    delete from public.inv_devoluciones where cuenta = p_cuenta and fecha < now() - interval '180 days' returning 1
  )
  select (select count(*)::int from up) + 0 * (select count(*)::int from viejas);
$$;

create function public.inv_marcar_sync(p_cuenta text, p_ok boolean, p_error text, p_articulos int, p_ms int) returns void
language sql security definer set search_path = '' as $$
  update public.inv_sync set ultimo_intento = now(),
    ultimo_ok = case when p_ok then now() else ultimo_ok end,
    error = case when p_ok then null else left(p_error, 500) end,
    articulos = coalesce(p_articulos, articulos), duracion_ms = p_ms
  where cuenta = p_cuenta;
$$;

do $$
declare f text;
begin
  foreach f in array array[
    'inv_cuentas()', 'inv_guardar_articulos(text, jsonb)', 'inv_cerrar_articulos(text, timestamptz)',
    'inv_guardar_movimientos(text, jsonb, jsonb, jsonb)', 'inv_devoluciones_pendientes(text, int, int)',
    'inv_guardar_devoluciones(text, jsonb)', 'inv_marcar_sync(text, boolean, text, int, int)', 'inv_alta_cuenta()', 'inv_ajustes_tocar()'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- ───────── Lo que ve el panel ─────────

-- Estado de cada artículo:
--   cero      stock ≤ 0
--   bajo      stock ≤ stock mínimo de Effi; o, sin mínimo, le quedan menos de dias_cobertura_min días de venta
--   quieto    con stock y sin ventas en dias_sin_movimiento
--   lento     el stock alcanza para más de dias_lento días de venta
--   ok        lo demás
-- Motivos para bodega (puede tener varios): negativo, cero_con_ventas, devolucion (guías devueltas sin devolución
-- registrada), orden_compra (en cero o bajo con unidades en órdenes de compra), ajuste (salidas por ajustes) y
-- alto_sin_venta (mucho stock sin ventas: revisar el conteo).
-- Solo artículos físicos con control de stock (tipo 1-3 y gestión de stock 2 o más) y fuera de las exclusiones.
create function public.inv_panel(p_cuenta text) returns jsonb
language sql stable security definer set search_path = '' as $$
  with permitido as (
    select p_cuenta = any (public.app_cuentas_visibles_en(array['inventario'])) as ok
  ),
  cfg as (
    select j.* from public.inv_ajustes j where j.cuenta = p_cuenta and (select ok from permitido)
  ),
  dev as (
    select (x ->> 'articulo')::bigint as id, sum((x ->> 'cantidad')::numeric) as und, count(distinct (d.sucursal, d.id))::int as guias
    from public.inv_devoluciones d cross join cfg c, jsonb_array_elements(d.articulos) as x
    where d.cuenta = p_cuenta and d.devolucion_registrada is false
      and d.fecha >= now() - make_interval(days => c.dias_revision)
    group by 1
  ),
  base as (
    select a.*, c.dias_ventas, c.dias_cobertura_min, c.dias_lento, c.min_vendidas_cero, c.stock_alto_sin_venta, c.min_unidades_ajuste,
      case when a.vendidas_ventana > 0 then a.vendidas_ventana / c.dias_ventas end as diario,
      coalesce(dev.und, 0) as dev_und, coalesce(dev.guias, 0) as dev_guias
    from public.inv_articulos a
    cross join cfg c
    left join dev on dev.id = a.id
    where a.cuenta = p_cuenta
      and a.t_articulo in (1, 2, 3) and coalesce(a.gestion_stock, 0) >= 2
      and not (a.id = any (c.excluir_ids))
      and not (coalesce(a.referencia, '') = any (c.excluir_referencias))
      and not (coalesce(a.categoria, '') = any (c.excluir_categorias))
  ),
  est as (
    select b.*,
      case when b.diario > 0 then round(b.stock / b.diario, 1) end as cobertura,
      case
        when b.stock <= 0 then 'cero'
        when b.stock_minimo > 0 and b.stock <= b.stock_minimo then 'bajo'
        when b.stock_minimo <= 0 and b.diario > 0 and b.stock / b.diario < b.dias_cobertura_min then 'bajo'
        when b.vendidas_movimiento = 0 then 'quieto'
        when b.diario > 0 and b.stock / b.diario > b.dias_lento then 'lento'
        else 'ok'
      end as estado
    from base b
  ),
  mot as (
    select e.*, array_remove(array[
      case when e.stock < 0 then 'negativo' end,
      case when e.stock <= 0 and e.vendidas_ventana >= e.min_vendidas_cero then 'cero_con_ventas' end,
      case when e.dev_und > 0 then 'devolucion' end,
      case when e.stock_orden_c > 0 and e.estado in ('cero', 'bajo') then 'orden_compra' end,
      case when e.ajuste_salidas >= e.min_unidades_ajuste then 'ajuste' end,
      case when e.stock >= e.stock_alto_sin_venta and e.vendidas_movimiento = 0 then 'alto_sin_venta' end
    ], null) as motivos
    from est e
  ),
  -- Artículos físicos (sin el flete ni otros servicios) para nombrar lo que volvió en cada guía devuelta.
  fisicos as (
    select a.id, a.nombre from public.inv_articulos a
    where a.cuenta = p_cuenta and (select ok from permitido) and a.t_articulo in (1, 2, 3) and coalesce(a.gestion_stock, 0) >= 2
  )
  select jsonb_build_object(
    'ajustes', (select to_jsonb(c) - 'cuenta' from cfg c),
    'sync', (select to_jsonb(s) - 'cuenta' from public.inv_sync s where s.cuenta = p_cuenta and (select ok from permitido)),
    'articulos', coalesce((select jsonb_agg(jsonb_build_object(
        'id', m.id, 'ref', m.referencia, 'nombre', m.nombre, 'cat', m.categoria, 'marca', m.marca,
        'stock', m.stock, 'min', m.stock_minimo, 'opt', m.stock_optimo, 'oc', m.stock_orden_c, 'costo', m.costo,
        'bodegas', m.bodegas, 'v7', m.vendidas_7, 'vv', m.vendidas_ventana, 'vm', m.vendidas_movimiento,
        'aj', m.ajuste_salidas, 'ajn', m.ajustes, 'ajr', m.ajuste_responsable, 'dev', m.dev_und, 'devg', m.dev_guias,
        'cob', m.cobertura, 'estado', m.estado, 'motivos', to_jsonb(m.motivos)
      ) order by m.nombre) from mot m), '[]'::jsonb),
    'devoluciones', coalesce((select jsonb_agg(jsonb_build_object(
        'guia', d.guia, 'sucursal', d.sucursal, 'id', d.id, 'fecha', d.fecha,
        'articulos', (select coalesce(jsonb_agg(jsonb_build_object('id', n.id, 'nombre', n.nombre, 'cantidad', (x ->> 'cantidad')::numeric)), '[]'::jsonb)
                      from jsonb_array_elements(d.articulos) x join fisicos n on n.id = (x ->> 'articulo')::bigint)
      ) order by d.fecha desc)
      from public.inv_devoluciones d cross join cfg c
      where d.cuenta = p_cuenta and d.devolucion_registrada is false and d.fecha >= now() - make_interval(days => c.dias_revision)
        and exists (select 1 from jsonb_array_elements(d.articulos) x join fisicos n on n.id = (x ->> 'articulo')::bigint)), '[]'::jsonb),
    'excluidos', (select count(*)::int from public.inv_articulos a cross join cfg c where a.cuenta = p_cuenta
      and (a.id = any (c.excluir_ids) or coalesce(a.referencia, '') = any (c.excluir_referencias) or coalesce(a.categoria, '') = any (c.excluir_categorias)))
  );
$$;
revoke all on function public.inv_panel(text) from public, anon;
grant execute on function public.inv_panel(text) to authenticated;

-- Dos pasadas para que cada una quepa holgada en el tiempo de una Edge Function:
--   stock        catálogo y stock por bodega, cada 10 min
--   movimientos  ventas por artículo, ajustes y guías devueltas, cada 30 min
create function public.inv_refrescar(p_parte text) returns bigint
language sql security definer set search_path = '' as $$
  select net.http_post(
    url := public.effi_functions_url() || 'inventario?parte=' || p_parte,
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-sync-token', (select decrypted_secret from vault.decrypted_secrets where name = 'effi_sync_token')),
    body := '{}'::jsonb, timeout_milliseconds := 150000);
$$;
revoke all on function public.inv_refrescar(text) from public, anon, authenticated;
select cron.schedule('inventario-stock', '*/10 * * * *', $$ select public.inv_refrescar('stock'); $$);
select cron.schedule('inventario-movimientos', '4,34 * * * *', $$ select public.inv_refrescar('movimientos'); $$);
