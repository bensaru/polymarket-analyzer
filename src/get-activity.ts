#!/usr/bin/env node
/**
 * Fetch all Polymarket activity for a user via the Data API.
 * Uses GET /activity with pagination (limit=500, offset).
 *
 * Usage:
 *   npx tsx src/get-activity.ts --user xdd07070
 *   npx tsx src/get-activity.ts --address 0x25e28169faea17421fcd4cc361f6436d1e449a09
 *   npx tsx src/get-activity.ts --user xdd07070 --out activity.json
 */

const DATA_API = "https://data-api.polymarket.com";
const GAMMA_API = "https://gamma-api.polymarket.com";
const LIMIT = 500;
const MAX_OFFSET = 3000; // Polymarket API limit

async function resolveUsername(username: string): Promise<string | null> {
  const clean = username.replace(/^@/, "");
  const res = await fetch(
    `${GAMMA_API}/public-search?q=${encodeURIComponent(clean)}&search_profiles=true`
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { profiles?: { proxyWallet: string }[] };
  return data.profiles?.[0]?.proxyWallet ?? null;
}

async function fetchActivityPage(
  address: string,
  offset: number
): Promise<unknown[]> {
  const url = `${DATA_API}/activity?user=${address}&limit=${LIMIT}&offset=${offset}&sortBy=TIMESTAMP&sortDirection=DESC`;
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text();
    if (text.includes("max historical activity offset")) return [];
    throw new Error(`API error ${res.status}: ${text}`);
  }
  return res.json();
}

async function fetchAllActivity(address: string): Promise<unknown[]> {
  const all: unknown[] = [];
  let offset = 0;
  let hasMore = true;

  while (hasMore) {
    const page = await fetchActivityPage(address, offset);
    all.push(...page);
    if (page.length < LIMIT || offset + LIMIT >= MAX_OFFSET) hasMore = false;
    else offset += LIMIT;
    if (page.length > 0) {
      process.stdout.write(`\rFetched ${all.length} activities...`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return all;
}

function parseArgs(): {
  user?: string;
  address?: string;
  out?: string;
} {
  const args = process.argv.slice(2);
  const out: { user?: string; address?: string; out?: string } = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--user" && args[i + 1]) out.user = args[++i];
    else if (args[i] === "--address" && args[i + 1]) out.address = args[++i];
    else if (args[i] === "--out" && args[i + 1]) out.out = args[++i];
  }
  return out;
}

async function main() {
  const { user, address, out } = parseArgs();
  let wallet = address;

  if (!wallet && user) {
    console.log(`Resolving username @${user}...`);
    wallet = await resolveUsername(user);
    if (!wallet) {
      console.error(`Could not resolve username "${user}" to wallet address.`);
      process.exit(1);
    }
    console.log(`Resolved: ${wallet}`);
  }

  if (!wallet) {
    console.error("Usage: npx tsx src/get-activity.ts --user <username> | --address <0x...> [--out file.json]");
    process.exit(1);
  }

  console.log("Fetching activity from Polymarket Data API...");
  const activity = await fetchAllActivity(wallet);
  console.log(`\nFetched ${activity.length} total activities.`);

  const result = { user: user ?? undefined, address: wallet, count: activity.length, activity };
  const json = JSON.stringify(result, null, 2);

  if (out) {
    const fs = await import("fs/promises");
    await fs.writeFile(out, json, "utf-8");
    console.log(`Saved to ${out}`);
  } else {
    console.log(json);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
