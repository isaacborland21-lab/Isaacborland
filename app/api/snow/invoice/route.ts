import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabaseAdmin";
import { fail, isResponse, loadSettings } from "@/lib/graffitiServer";
import { loadTz } from "@/lib/sidewalksServer";
import { isMonth } from "@/lib/graffiti";
import {
  MAX_CLIENTS,
  NO_CLIENT,
  PricedLine,
  SnowClient,
  buildSnowCsv,
  dayOf,
  dollarsToCents,
  isBillMode,
  isBilled,
  monthOf,
  priceLines,
  snowInvoiceNo,
} from "@/lib/snowInvoice";
import {
  CLIENT_COLS,
  invoiceDbError,
  loadAssignments,
  loadClients,
  loadInvoices,
  loadMonthLines,
  openMonths,
  requireSnowInvoice,
  toClient,
} from "@/lib/snowInvoiceServer";

export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

const noStore = { "Cache-Control": "no-store, must-revalidate" };
const text = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, max);
  return s === "" ? null : s;
};
const idOf = (v: unknown): number | null => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);

type Ctx = { tz: string; clients: SnowClient[]; byId: Map<number, SnowClient> };

async function context(db: ReturnType<typeof getSupabaseAdmin>): Promise<Ctx> {
  const [tz, clients] = await Promise.all([loadTz(db), loadClients(db)]);
  return { tz, clients, byId: new Map(clients.map((c) => [c.id, c])) };
}

async function pricedMonth(db: ReturnType<typeof getSupabaseAdmin>, month: string, ctx: Ctx): Promise<PricedLine[]> {
  const [lines, a] = await Promise.all([loadMonthLines(db, month, ctx.tz), loadAssignments(db)]);
  return priceLines(lines, a, ctx.byId, ctx.tz);
}

/**
 * GET ?month=YYYY-MM                                      -> the invoicing page data
 * GET ?month=YYYY-MM&format=csv&client=<id|none>[&invoice=<id>]  -> one client's invoice as a spreadsheet
 * GET ?format=spots                                        -> every spot with its route(s), client and price
 */
export async function GET(request: Request) {
  const who = await requireSnowInvoice();
  if (isResponse(who)) return who;
  const url = new URL(request.url);
  const db = getSupabaseAdmin();
  try {
    const ctx = await context(db);
    const currentMonth = monthOf(new Date().toISOString(), ctx.tz);
    const monthRaw = url.searchParams.get("month");
    const month = isMonth(monthRaw) ? monthRaw : currentMonth;

    if (url.searchParams.get("format") === "spots") {
      const [places, locs, routes] = await Promise.all([
        db.from("snow_dispatch_places").select("id, name, address, client_id, price_cents, price_deep_cents, bill_with_id, bill_once_daily").order("name", { ascending: true }),
        db.from("snow_dispatch_locations").select("place_id, route_id"),
        db.from("snow_dispatch_routes").select("id, name"),
      ]);
      if (places.error) return invoiceDbError(places.error.message);
      const routeName = new Map((routes.data ?? []).map((r) => [Number((r as Record<string, unknown>).id), String((r as Record<string, unknown>).name)]));
      const routesOf = new Map<number, string[]>();
      for (const l of locs.data ?? []) {
        const r = l as Record<string, unknown>;
        const list = routesOf.get(Number(r.place_id)) ?? routesOf.set(Number(r.place_id), []).get(Number(r.place_id))!;
        const n = routeName.get(Number(r.route_id));
        if (n && !list.includes(n)) list.push(n);
      }
      const spots = (places.data ?? []).map((row) => {
        const r = row as Record<string, unknown>;
        return {
          id: Number(r.id),
          name: String(r.name ?? ""),
          address: (r.address as string | null) ?? null,
          client_id: r.client_id === null ? null : Number(r.client_id),
          price_cents: r.price_cents === null ? null : Number(r.price_cents),
          price_deep_cents: r.price_deep_cents === null || r.price_deep_cents === undefined ? null : Number(r.price_deep_cents),
          bill_with_id: r.bill_with_id === null || r.bill_with_id === undefined ? null : Number(r.bill_with_id),
          bill_once_daily: r.bill_once_daily === true,
          routes: routesOf.get(Number(r.id)) ?? [],
        };
      });
      return NextResponse.json({ spots }, { headers: noStore });
    }

    const [lines, invoices] = await Promise.all([pricedMonth(db, month, ctx), loadInvoices(db)]);

    if (url.searchParams.get("format") === "csv") {
      const cParam = url.searchParams.get("client");
      const invParam = url.searchParams.get("invoice");
      const inv = invParam ? invoices.find((i) => String(i.id) === invParam) : undefined;
      if (invParam && !inv) return fail("That invoice wasn't found.", 404);
      let pick: PricedLine[];
      let clientName: string;
      let client: SnowClient | null = null;
      let no: string;
      if (inv) {
        const ids = new Set(inv.line_ids);
        pick = lines.filter((l) => ids.has(l.id));
        clientName = inv.client_name;
        client = inv.client_id !== null ? ctx.byId.get(inv.client_id) ?? null : null;
        no = inv.invoice_no;
      } else if (cParam === NO_CLIENT) {
        pick = lines.filter((l) => l.bill_client_id === null && l.invoice_id === null);
        clientName = "No client yet";
        no = "DRAFT";
      } else {
        const cid = idOf(cParam);
        client = cid !== null ? ctx.byId.get(cid) ?? null : null;
        if (!client) return fail("Pick a client.", 400);
        pick = lines.filter((l) => l.bill_client_id === client!.id && l.invoice_id === null);
        clientName = client.name;
        no = snowInvoiceNo(month, client.name, invoices.map((i) => i.invoice_no));
      }
      const csv = buildSnowCsv(pick, { invoiceNo: no, clientName, month, tz: ctx.tz, client });
      const slug = clientName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "client";
      return new Response(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="snow-invoice-${slug}-${month}${inv ? `-${inv.id}` : ""}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    const monthInvoices = invoices.filter((i) => i.month === month);
    const shared = await loadSettings(db).catch(() => null);
    return NextResponse.json(
      {
        month,
        currentMonth,
        tz: ctx.tz,
        biz: { name: shared?.biz_name ?? "", address: shared?.biz_address ?? "", contact: shared?.biz_contact ?? "", terms: shared?.terms ?? "" },
        clients: ctx.clients,
        lines: lines.map((l) => ({ ...l, day: dayOf(l.done_at, ctx.tz) })),
        invoices: monthInvoices,
        nextNos: Object.fromEntries(ctx.clients.map((c) => [c.id, snowInvoiceNo(month, c.name, invoices.map((i) => i.invoice_no))])),
        openMonths: await openMonths(db, ctx.tz),
        today: dayOf(new Date().toISOString(), ctx.tz),
      },
      { headers: noStore },
    );
  } catch (e) {
    return invoiceDbError(e instanceof Error ? e.message : "Couldn't load snow invoicing.");
  }
}

/**
 * POST { action, ... }
 *   client_save   { id?, name, bill_to, bill_mode, rate, min_minutes, round_to, notes }
 *   client_remove { id }                    deleted if never invoiced, otherwise hidden
 *   spot_client   { place_ids: [], client_id | null }
 *   spot_price    { place_id, price | "", deep? }  per-push price for one spot ("" = use the client's rate); deep = the 4"+ price
 *   spot_link     { place_id, with_id | null }   bill this spot together with another one, once per day (null = on its own)
 *   spot_once     { place_id, once }        true = bill this spot once per day however many crews finish it
 *   day_deep      { date, deep }            mark every open push finished that day as a 4"+ storm (or not)
 *   line_set      { id, client_id?, amount?, excluded?, deep? }   only lines not on a sent invoice
 *   line_add      { date, client_id, place_name, description, amount }
 *   line_delete   { id }
 *   mark          { client_id, month, invoice_no?, invoice_date? }   freeze this client's open lines for the month
 *   unmark        { id }
 */
export async function POST(request: Request) {
  const who = await requireSnowInvoice();
  if (isResponse(who)) return who;
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fail("Invalid request.", 400);
    body = parsed as Record<string, unknown>;
  } catch {
    return fail("Invalid request.", 400);
  }
  const db = getSupabaseAdmin();
  const now = new Date().toISOString();
  try {
    switch (body.action) {
      case "client_save": {
        const name = text(body.name, 80);
        if (!name) return fail("Give the client a name.", 400);
        const rate = dollarsToCents(body.rate);
        if (body.rate !== undefined && body.rate !== "" && rate === null) return fail("The rate should be a dollar amount, like 85 or 85.00.", 400);
        const rateDeep = body.rate_deep === undefined || body.rate_deep === "" || body.rate_deep === null ? null : dollarsToCents(body.rate_deep);
        if (rateDeep === null && !(body.rate_deep === undefined || body.rate_deep === "" || body.rate_deep === null)) return fail('The 4"+ rate should be a dollar amount.', 400);
        const minMin = Math.max(0, Math.min(1440, Math.round(Number(body.min_minutes ?? 0) || 0)));
        const round = Math.max(1, Math.min(60, Math.round(Number(body.round_to ?? 1) || 1)));
        const row = {
          name,
          bill_to: text(body.bill_to, 600),
          bill_mode: isBillMode(body.bill_mode) ? body.bill_mode : "per_push",
          rate_cents: rate ?? 0,
          rate_deep_cents: rateDeep,
          min_minutes: minMin,
          round_to: round,
          notes: text(body.notes, 600),
          updated_at: now,
        };
        const id = idOf(body.id);
        if (id) {
          const up = await db.from("snow_clients").update(row).eq("id", id).select(CLIENT_COLS).single();
          if (up.error) return invoiceDbError(up.error.message);
          return NextResponse.json({ client: toClient(up.data as Record<string, unknown>) });
        }
        const existing = await loadClients(db);
        if (existing.filter((c) => c.active).length >= MAX_CLIENTS) return fail(`You can have up to ${MAX_CLIENTS} clients.`, 400);
        const pos = existing.reduce((m, c) => Math.max(m, c.position), 0) + 1;
        const ins = await db.from("snow_clients").insert({ ...row, position: pos }).select(CLIENT_COLS).single();
        if (ins.error) return invoiceDbError(ins.error.message);
        return NextResponse.json({ client: toClient(ins.data as Record<string, unknown>) });
      }

      case "client_remove": {
        const id = idOf(body.id);
        if (!id) return fail("Bad client.", 400);
        // spots go back to "no client"; open lines picked by hand for this client do too
        const a = await db.from("snow_dispatch_places").update({ client_id: null }).eq("client_id", id);
        if (a.error) return invoiceDbError(a.error.message);
        const b = await db.from("snow_billing_lines").update({ client_id: null }).eq("client_id", id).is("invoice_id", null);
        if (b.error) return invoiceDbError(b.error.message);
        const used = await db.from("snow_invoices").select("id").eq("client_id", id).limit(1);
        if (used.error) return invoiceDbError(used.error.message);
        if ((used.data ?? []).length > 0) {
          const h = await db.from("snow_clients").update({ active: false, updated_at: now }).eq("id", id);
          if (h.error) return invoiceDbError(h.error.message);
          return NextResponse.json({ ok: true, hidden: true });
        }
        const d = await db.from("snow_clients").delete().eq("id", id);
        if (d.error) return invoiceDbError(d.error.message);
        return NextResponse.json({ ok: true });
      }

      case "spot_client": {
        const ids = Array.isArray(body.place_ids) ? Array.from(new Set((body.place_ids as unknown[]).map(idOf).filter((n): n is number => n !== null))).slice(0, 500) : [];
        if (ids.length === 0) return fail("Pick at least one spot.", 400);
        const cid = body.client_id === null || body.client_id === "" ? null : idOf(body.client_id);
        if (body.client_id !== null && body.client_id !== "" && cid === null) return fail("Bad client.", 400);
        if (cid !== null) {
          const c = await db.from("snow_clients").select("id").eq("id", cid).eq("active", true).maybeSingle();
          if (c.error || !c.data) return fail("That client no longer exists.", 404);
        }
        const up = await db.from("snow_dispatch_places").update({ client_id: cid }).in("id", ids).select("id");
        if (up.error) return invoiceDbError(up.error.message);
        return NextResponse.json({ ok: true, updated: up.data?.length ?? 0 });
      }

      case "spot_price": {
        const id = idOf(body.place_id);
        if (!id) return fail("Bad spot.", 400);
        const cents = body.price === "" || body.price === null || body.price === undefined ? null : dollarsToCents(body.price);
        if (cents === null && !(body.price === "" || body.price === null || body.price === undefined)) return fail("The price should be a dollar amount.", 400);
        const up = await db.from("snow_dispatch_places").update(body.deep === true ? { price_deep_cents: cents } : { price_cents: cents }).eq("id", id).select("id").single();
        if (up.error) return invoiceDbError(up.error.message);
        return NextResponse.json({ ok: true });
      }

      case "spot_link": {
        const id = idOf(body.place_id);
        if (!id) return fail("Bad spot.", 400);
        const withId = body.with_id === null ? null : idOf(body.with_id);
        if (body.with_id !== null && withId === null) return fail("Pick the spot to link to.", 400);
        if (withId !== null) {
          if (withId === id) return fail("Pick two different spots.", 400);
          const cur = await db.from("snow_dispatch_places").select("id, bill_with_id").or(`id.in.(${id},${withId}),bill_with_id.eq.${id}`);
          if (cur.error) return invoiceDbError(cur.error.message);
          const rows = (cur.data ?? []) as Record<string, unknown>[];
          const main = rows.find((r) => Number(r.id) === withId);
          if (!main || !rows.some((r) => Number(r.id) === id)) return fail("That spot no longer exists.", 404);
          // one level only: everything in a group points straight at its main spot
          if (main.bill_with_id !== null) return fail("That spot already bills with another one. Link to the main spot instead.", 409);
          if (rows.some((r) => Number(r.bill_with_id) === id)) return fail("Other spots bill with this one. Unlink them first.", 409);
        }
        const up = await db.from("snow_dispatch_places").update({ bill_with_id: withId }).eq("id", id).select("id").single();
        if (up.error) return invoiceDbError(up.error.message);
        return NextResponse.json({ ok: true });
      }

      case "spot_once": {
        const id = idOf(body.place_id);
        if (!id) return fail("Bad spot.", 400);
        const up = await db.from("snow_dispatch_places").update({ bill_once_daily: body.once === true }).eq("id", id).select("id").single();
        if (up.error) return invoiceDbError(up.error.message);
        return NextResponse.json({ ok: true });
      }

      case "line_set": {
        const id = idOf(body.id);
        if (!id) return fail("Bad line.", 400);
        const cur = await db.from("snow_billing_lines").select("invoice_id").eq("id", id).maybeSingle();
        if (cur.error) return invoiceDbError(cur.error.message);
        if (!cur.data) return fail("Line not found.", 404);
        if ((cur.data as Record<string, unknown>).invoice_id !== null) return fail("That line is on a sent invoice. Undo the invoice first.", 409);
        const patch: Record<string, unknown> = {};
        if ("client_id" in body) {
          const cid = body.client_id === null || body.client_id === "" ? null : idOf(body.client_id);
          if (body.client_id !== null && body.client_id !== "" && cid === null) return fail("Bad client.", 400);
          patch.client_id = cid;
        }
        if ("amount" in body) {
          const cents = body.amount === "" || body.amount === null ? null : dollarsToCents(body.amount);
          if (cents === null && !(body.amount === "" || body.amount === null)) return fail("The amount should be a dollar amount.", 400);
          patch.amount_cents = cents;
        }
        if ("excluded" in body) patch.excluded = body.excluded === true;
        if ("deep" in body) patch.deep = body.deep === true ? true : body.deep === false ? false : null;
        if (Object.keys(patch).length === 0) return fail("Nothing to change.", 400);
        const up = await db.from("snow_billing_lines").update(patch).eq("id", id).is("invoice_id", null).select("id");
        if (up.error) return invoiceDbError(up.error.message);
        return NextResponse.json({ ok: true });
      }

      case "day_deep": {
        const date = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null;
        if (!date) return fail("Pick the day of the storm.", 400);
        const ctx = await context(db);
        const lines = await loadMonthLines(db, date.slice(0, 7), ctx.tz);
        const ids = lines.filter((l) => l.invoice_id === null && dayOf(l.done_at, ctx.tz) === date).map((l) => l.id);
        if (ids.length === 0) return fail("No open pushes that day.", 400);
        const up = await db.from("snow_billing_lines").update({ deep: body.deep === true }).in("id", ids).is("invoice_id", null).select("id");
        if (up.error) return invoiceDbError(up.error.message);
        return NextResponse.json({ ok: true, updated: up.data?.length ?? 0 });
      }

      case "line_add": {
        const date = typeof body.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.date) ? body.date : null;
        if (!date) return fail("Pick the date of the work.", 400);
        const cid = idOf(body.client_id);
        if (!cid) return fail("Pick the client.", 400);
        const what = text(body.place_name, 120);
        const desc = text(body.description, 300);
        if (!what && !desc) return fail("Say where or what the work was.", 400);
        const cents = body.amount === "" || body.amount === undefined || body.amount === null ? null : dollarsToCents(body.amount);
        if (cents === null && !(body.amount === "" || body.amount === undefined || body.amount === null)) return fail("The amount should be a dollar amount.", 400);
        // noon that day in Denver-ish time: safely inside the right month in any US zone
        const doneAt = new Date(`${date}T19:00:00Z`).toISOString();
        const ins = await db.from("snow_billing_lines").insert({
          source: "manual",
          place_name: what,
          description: desc,
          client_id: cid,
          amount_cents: cents,
          done_at: doneAt,
          done_by_name: who.name,
        });
        if (ins.error) return invoiceDbError(ins.error.message);
        return NextResponse.json({ ok: true });
      }

      case "line_delete": {
        const id = idOf(body.id);
        if (!id) return fail("Bad line.", 400);
        const del = await db.from("snow_billing_lines").delete().eq("id", id).is("invoice_id", null).select("id");
        if (del.error) return invoiceDbError(del.error.message);
        if ((del.data ?? []).length === 0) return fail("That line is on a sent invoice, or already gone.", 409);
        return NextResponse.json({ ok: true });
      }

      case "mark": {
        const cid = idOf(body.client_id);
        if (!isMonth(body.month)) return fail("Bad month.", 400);
        const month = body.month as string;
        const ctx = await context(db);
        const client = cid !== null ? ctx.byId.get(cid) : undefined;
        if (!client) return fail("Pick a client.", 400);
        const [lines, invoices] = await Promise.all([pricedMonth(db, month, ctx), loadInvoices(db)]);
        const open = lines.filter((l) => l.invoice_id === null && l.bill_client_id === client.id && !l.excluded);
        // covered pushes are frozen with the invoice too (at $0), but they don't count as pushes
        const billed = open.filter(isBilled);
        if (billed.length === 0) return fail(`Nothing open for ${client.name} that month.`, 400);
        const unpriced = open.filter((l) => l.warn === "No rate set");
        if (unpriced.length > 0) return fail(`Set ${client.name}'s rate (or a price on those spots) first: ${unpriced.length} push${unpriced.length === 1 ? " has" : "es have"} no price.`, 400);
        const invoiceNo = text(body.invoice_no, 40) ?? snowInvoiceNo(month, client.name, invoices.map((i) => i.invoice_no));
        if (invoices.some((i) => i.invoice_no === invoiceNo)) return fail(`Invoice number ${invoiceNo} is already used.`, 409);
        const date = typeof body.invoice_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.invoice_date) ? body.invoice_date : dayOf(now, ctx.tz);
        const total = open.reduce((s, l) => s + l.cents, 0);
        const ins = await db
          .from("snow_invoices")
          .insert({
            client_id: client.id,
            client_name: client.name,
            month,
            invoice_no: invoiceNo,
            invoice_date: date,
            invoiced_at: now,
            invoiced_by: who.userId,
            pushes: billed.length,
            total_cents: total,
            line_ids: open.map((l) => l.id),
          })
          .select("id")
          .single();
        if (ins.error) return invoiceDbError(ins.error.message);
        const invId = Number((ins.data as Record<string, unknown>).id);
        // freeze each line's amount and client (one update per distinct amount keeps the calls few)
        const byCents = new Map<number, number[]>();
        for (const l of open) (byCents.get(l.cents) ?? byCents.set(l.cents, []).get(l.cents)!).push(l.id);
        for (const [cents, ids] of byCents) {
          const up = await db.from("snow_billing_lines").update({ invoice_id: invId, billed_cents: cents, billed_client_id: client.id }).in("id", ids).is("invoice_id", null);
          if (up.error) {
            await db.from("snow_billing_lines").update({ invoice_id: null, billed_cents: null, billed_client_id: null }).eq("invoice_id", invId);
            await db.from("snow_invoices").delete().eq("id", invId);
            return invoiceDbError(up.error.message);
          }
        }
        return NextResponse.json({ ok: true, id: invId, invoice_no: invoiceNo, total_cents: total, pushes: billed.length });
      }

      case "unmark": {
        const id = idOf(body.id);
        if (!id) return fail("Bad invoice.", 400);
        const up = await db.from("snow_billing_lines").update({ invoice_id: null, billed_cents: null, billed_client_id: null }).eq("invoice_id", id);
        if (up.error) return invoiceDbError(up.error.message);
        const del = await db.from("snow_invoices").delete().eq("id", id);
        if (del.error) return invoiceDbError(del.error.message);
        return NextResponse.json({ ok: true });
      }

      default:
        return fail("Unknown action.", 400);
    }
  } catch (e) {
    return invoiceDbError(e instanceof Error ? e.message : "Something went wrong.");
  }
}
