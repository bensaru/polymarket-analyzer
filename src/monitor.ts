#!/usr/bin/env node
/**
 * Monitor Polymarket user activity and send Telegram alerts on BUY.
 * Works for any Polymarket profile (username or wallet address).
 *
 * Usage:
 *   npx tsx src/monitor.ts --user <username>              # any Polymarket username
 *   npx tsx src/monitor.ts --address 0x...               # wallet address
 *   npx tsx src/monitor.ts --users user1,user2,user3     # multiple users
 *
 * Use .env for TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, and optional POLYMARKET_MONITOR_USER(S)
 */

import TelegramBot from "node-telegram-bot-api";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const DEFAULT_INTERVAL = 60;

try {
  const dotenv = await import("dotenv");
  dotenv.config();
} catch {
  /* dotenv optional */
}

async function resolveUsername(username: string): Promise<string | null> {
  const clean = username.replace(/^@/, "");
  const res = await fetch(
    `${GAMMA_API}/public-search?q=${encodeURIComponent(clean)}&search_profiles=true`
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { profiles?: { proxyWallet: string }[] };
  return data.profiles?.[0]?.proxyWallet ?? null;
}

async function fetchLatestActivity(address: string): Promise<unknown[]> {
  const url = `${DATA_API}/activity?user=${address}&limit=50&offset=0&sortBy=TIMESTAMP&sortDirection=DESC`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`API error ${res.status}`);
  return res.json();
}

function parseArgs(): { users: string[]; addresses: string[]; interval: number } {
  const args = process.argv.slice(2);
  const users: string[] = [];
  const addresses: string[] = [];
  let interval = DEFAULT_INTERVAL;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--user" && args[i + 1]) users.push(args[++i].trim());
    else if (args[i] === "--users" && args[i + 1]) users.push(...args[++i].split(",").map((u) => u.trim()).filter(Boolean));
    else if (args[i] === "--address" && args[i + 1]) addresses.push(args[++i].trim());
    else if (args[i] === "--addresses" && args[i + 1]) addresses.push(...args[++i].split(",").map((a) => a.trim()).filter(Boolean));
    else if (args[i] === "--interval" && args[i + 1]) interval = parseInt(args[++i], 10) || DEFAULT_INTERVAL;
  }
  const envUsers = (process.env.POLYMARKET_MONITOR_USER ?? process.env.POLYMARKET_MONITOR_USERS ?? "").split(",").map((u) => u.trim()).filter(Boolean);
  return { users: [...new Set([...users, ...envUsers])], addresses: [...new Set(addresses)], interval };
}

function getStatePath(wallet: string): string {
  const dir = join(__dirname, "..", "cache");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const safe = wallet.slice(2, 12);
  return join(dir, `monitor_${safe}.json`);
}

function loadSeenIds(wallet: string): Set<string> {
  const path = getStatePath(wallet);
  if (!existsSync(path)) return new Set();
  try {
    const data = JSON.parse(readFileSync(path, "utf-8")) as { seen?: string[] };
    return new Set(data.seen ?? []);
  } catch {
    return new Set();
  }
}

function saveSeenIds(wallet: string, seen: Set<string>): void {
  const path = getStatePath(wallet);
  writeFileSync(
    path,
    JSON.stringify({ seen: [...seen], updatedAt: new Date().toISOString() }, null, 2),
    "utf-8"
  );
}

function fmtUsdc(n: number): string {
  if (n >= 1000) return `$${(n / 1000).toFixed(1)}K`;
  return `$${n.toFixed(2)}`;
}

function fmtCents(p: number): string {
  return Math.round(p * 100) + "¢";
}

async function main() {
  const { users, addresses, interval } = parseArgs();
  const targets: { display: string; wallet: string }[] = [];

  for (const u of users) {
    const clean = u.replace(/^@/, "");
    console.log(`Resolving @${clean}...`);
    const wallet = await resolveUsername(clean);
    if (!wallet) {
      console.warn(`Could not resolve "${clean}" — skipping.`);
      continue;
    }
    targets.push({ display: clean, wallet });
  }

  for (const a of addresses) {
    if (a.startsWith("0x") && a.length === 42) {
      targets.push({ display: a.slice(0, 10) + "...", wallet: a });
    } else {
      console.warn(`Invalid address "${a}" — skipping.`);
    }
  }

  if (targets.length === 0) {
    console.error("No valid users. Usage: npx tsx src/monitor.ts --user <username> [--user ...] or --users u1,u2");
    console.error("Or set POLYMARKET_MONITOR_USER or POLYMARKET_MONITOR_USERS in .env");
    process.exit(1);
  }

  const token = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID ?? "").trim();

  if (!token || !chatId) {
    console.error("Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env or environment.");
    process.exit(1);
  }

  const bot = new TelegramBot(token);
  const names = targets.map((t) => "@" + t.display).join(", ");

  console.log(`Monitoring ${names} — checking every ${interval}s`);

  try {
    const msg = "Connected — Polymarket monitor is running.\n\nWatching: " + names + "\nBUY alerts will be sent here.";
    await bot.sendMessage(chatId, msg, { disable_web_page_preview: true });
    console.log("Connected message sent to Telegram.");
  } catch (e) {
    const err = e as Error;
    console.error("Failed to send Connected message:", err.message);
    if (err.message?.includes("chat not found") || err.message?.includes("blocked")) {
      console.error("Tip: Send /start to your bot first, or check TELEGRAM_CHAT_ID is correct.");
    }
  }

  const seenByWallet = new Map<string, Set<string>>();
  for (const t of targets) seenByWallet.set(t.wallet, loadSeenIds(t.wallet));

  async function check() {
    for (const { display, wallet } of targets) {
      try {
        const activity = (await fetchLatestActivity(wallet)) as Array<{
          timestamp?: number;
          type?: string;
          side?: string;
          title?: string;
          outcome?: string;
          usdcSize?: number;
          size?: number;
          price?: number;
          transactionHash?: string;
          eventSlug?: string;
        }>;

        const buys = activity.filter((e) => e.type === "TRADE" && e.side === "BUY");
        const seen = seenByWallet.get(wallet)!;

        for (const b of buys) {
          const id = b.transactionHash ?? `${b.timestamp}-${b.title}-${b.usdcSize}`;
          if (seen.has(id)) continue;
          seen.add(id);

          const market = b.title ?? "Unknown";
          const outcome = b.outcome ?? "—";
          const usdc = b.usdcSize ?? b.size ?? 0;
          const price = fmtCents(b.price ?? 0);
          const url = b.eventSlug ? `https://polymarket.com/event/${b.eventSlug}` : "https://polymarket.com";

          const msg = "BUY alert — @" + display + "\n\n" +
            "Market: " + market + "\n" +
            outcome + " @ " + price + "\n" +
            "Amount: " + fmtUsdc(usdc) + "\n\n" +
            url;

          try {
            await bot.sendMessage(chatId, msg);
            console.log(`[Alert] @${display} BUY: ${market} — ${fmtUsdc(usdc)}`);
          } catch (sendErr) {
            console.error("Failed to send BUY alert:", (sendErr as Error).message);
          }
        }

        if (seen.size > 500) {
          const arr = [...seen].slice(-400);
          seenByWallet.set(wallet, new Set(arr));
        }
        saveSeenIds(wallet, seenByWallet.get(wallet)!);
      } catch (e) {
        console.error(`Check failed for @${display}:`, (e as Error).message);
      }
    }
  }

  await check();
  setInterval(check, interval * 1000);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
