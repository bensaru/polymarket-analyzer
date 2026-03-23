/**
 * Express server: serves frontend + proxies Polymarket API (avoids CORS)
 */

import express from "express";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const app = express();
const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const LIMIT = 500;

app.use(express.static(join(__dirname, "../public")));

app.get("/api/resolve", async (req, res) => {
  const user = req.query.user as string;
  if (!user) return res.status(400).json({ error: "Missing user" });
  try {
    const clean = user.replace(/^@/, "");
    const r = await fetch(
      `${GAMMA_API}/public-search?q=${encodeURIComponent(clean)}&search_profiles=true`
    );
    const data = (await r.json()) as { profiles?: { proxyWallet: string }[] };
    const address = data.profiles?.[0]?.proxyWallet ?? null;
    res.json({ address, username: clean });
  } catch (e) {
    res.status(500).json({ error: (e as Error).message });
  }
});

app.get("/api/activity", async (req, res) => {
  const user = req.query.user as string;
  const address = req.query.address as string;
  let wallet = address;
  if (!wallet && user) {
    const clean = user.replace(/^@/, "");
    const r = await fetch(
      `${GAMMA_API}/public-search?q=${encodeURIComponent(clean)}&search_profiles=true`
    );
    const data = (await r.json()) as { profiles?: { proxyWallet: string }[] };
    wallet = data.profiles?.[0]?.proxyWallet ?? "";
  }
  if (!wallet) return res.status(400).json({ error: "Provide user or address" });

  const MAX_OFFSET = 3000; // Polymarket API limit
  const [activityRes, positionsRes, closedRes] = await Promise.all([
    (async () => {
      const all: unknown[] = [];
      let offset = 0;
      let hasMore = true;
      while (hasMore) {
        const url = `${DATA_API}/activity?user=${wallet}&limit=${LIMIT}&offset=${offset}&sortBy=TIMESTAMP&sortDirection=DESC`;
        const r = await fetch(url);
        if (!r.ok) {
          const text = await r.text();
          if (text.includes("max historical activity offset")) break;
          throw new Error(text);
        }
        const page = (await r.json()) as unknown[];
        all.push(...page);
        if (page.length < LIMIT || offset + LIMIT >= MAX_OFFSET) hasMore = false;
        else offset += LIMIT;
        await new Promise((x) => setTimeout(x, 200));
      }
      return all;
    })(),
    fetch(`${DATA_API}/positions?user=${wallet}`).then((r) => r.ok ? r.json() : []),
    fetch(`${DATA_API}/closed-positions?user=${wallet}`).then((r) => r.ok ? r.json() : []),
  ]);

  const all = activityRes;
  const positions = positionsRes as Record<string, unknown>[];
  const closedPositions = closedRes as Record<string, unknown>[];

  const positionByCond = new Map<string, Record<string, unknown>>();
  for (const p of positions) {
    const c = p.conditionId as string;
    if (c) positionByCond.set(c, { ...p, closed: false });
  }
  for (const p of closedPositions) {
    const c = p.conditionId as string;
    if (c && !positionByCond.has(c)) positionByCond.set(c, { ...p, closed: true });
  }

  const byMarket = new Map<string, unknown[]>();
  for (const item of all) {
    const c = (item as { conditionId?: string }).conditionId ?? "other";
    if (!byMarket.has(c)) byMarket.set(c, []);
    byMarket.get(c)!.push(item);
  }

  const markets = Array.from(byMarket.entries()).map(([conditionId, events]) => {
    const first = events[0] as { title?: string; slug?: string; eventSlug?: string; icon?: string };
    const sorted = events.sort((a, b) => (b as { timestamp?: number }).timestamp! - (a as { timestamp?: number }).timestamp!);
    const pos = positionByCond.get(conditionId);

    let avgPrice = 0;
    let curPrice = 0;
    let size = 0;
    let value = 0;
    let pnl = 0;
    let percentPnl: number | null = null;
    let outcome = "";
    let icon = first?.icon;

    if (pos) {
      avgPrice = (pos.avgPrice as number) ?? 0;
      curPrice = (pos.curPrice as number) ?? 0;
      outcome = (pos.outcome as string) ?? "";
      icon = (pos.icon as string) ?? icon;
      if (pos.closed) {
        const totalBought = (pos.totalBought as number) ?? 0;
        const realized = (pos.realizedPnl as number) ?? 0;
        pnl = realized;
        value = totalBought + realized;
        size = totalBought;
        percentPnl = totalBought > 0 ? (realized / totalBought) * 100 : 0;
      } else {
        size = (pos.size as number) ?? 0;
        value = (pos.currentValue as number) ?? 0;
        pnl = (pos.cashPnl as number) ?? 0;
        percentPnl = (pos.percentPnl as number) ?? null;
      }
    } else {
      let buyUsdc = 0, sellUsdc = 0, redeemUsdc = 0;
      let buySize = 0, sellSize = 0;
      for (const e of sorted) {
        const ev = e as { type?: string; side?: string; usdcSize?: number; size?: number; outcome?: string };
        const amt = ev.usdcSize ?? 0;
        const sz = ev.size ?? 0;
        if (ev.type === "REDEEM") redeemUsdc += amt;
        else if (ev.type === "TRADE" && ev.side === "BUY") {
          buyUsdc += amt;
          buySize += sz;
        } else if (ev.type === "TRADE" && ev.side === "SELL") {
          sellUsdc += amt;
          sellSize += sz;
        }
        if (ev.outcome) outcome = ev.outcome;
      }
      pnl = sellUsdc + redeemUsdc - buyUsdc;
      value = sellUsdc + redeemUsdc;
      size = buySize - sellSize;
      if (buySize > 0) avgPrice = buyUsdc / buySize;
      percentPnl = buyUsdc > 0 ? (pnl / buyUsdc) * 100 : 0;
    }

    return {
      conditionId,
      title: (pos?.title as string) ?? first?.title ?? "Unknown",
      slug: (pos?.slug as string) ?? first?.slug ?? first?.eventSlug ?? "",
      eventSlug: (pos?.eventSlug as string) ?? first?.eventSlug ?? first?.slug ?? "",
      icon,
      outcome,
      avgPrice,
      curPrice,
      size,
      value,
      pnl,
      percentPnl,
      events: sorted,
    };
  });

  res.json({ address: wallet, markets });
});

const PORT = process.env.PORT ?? 3333;
app.listen(PORT, () => {
  console.log(`Polymarket Activity UI: http://localhost:${PORT}`);
});
