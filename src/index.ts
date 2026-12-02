import {
  DATA_FILE,
  SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_STORAGE_BUCKET,
  SUPABASE_STORAGE_OBJECT,
  SUPABASE_URL,
  WATCH_SOURCES
} from "./config.ts";
import { collectShopifySource } from "./shopify.ts";
import { loadStoredState, saveStoredState } from "./storage.ts";
import { sendProductNotification, TelegramRejection } from "./telegram.ts";
import type { Product } from "./types.ts";

const dryRun = process.argv.includes("--dry-run") || process.env.DRY_RUN === "1";
const baseline = process.argv.includes("--baseline");

async function main(): Promise<void> {
  const storageConfig = {
    dataFile: DATA_FILE,
    supabaseUrl: SUPABASE_URL,
    supabaseServiceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
    supabaseStorageBucket: SUPABASE_STORAGE_BUCKET,
    supabaseStorageObject: SUPABASE_STORAGE_OBJECT
  };
  const { products: previousProducts, pending: previousPending } = await loadStoredState(storageConfig);
  const allCurrentProducts: Product[] = [];
  const newProductsByCategory = new Map<string, Product[]>();
  const failures: string[] = [];

  for (const source of WATCH_SOURCES) {
    console.log(`Collecting ${source.name}...`);
    try {
      const products = await collectShopifySource(source);
      allCurrentProducts.push(...products);

      const newProducts = products.filter((product) => !hasSeenProduct(product, [...previousProducts, ...previousPending]));
      newProductsByCategory.set(source.name, newProducts);
      console.log(`${source.name}: ${products.length} products, ${newProducts.length} new`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(message);
      newProductsByCategory.set(source.name, []);
      console.error(`${source.name}: failed - ${message}`);
    }
  }

  if (failures.length === WATCH_SOURCES.length && (baseline || dryRun || previousPending.length === 0)) {
    throw new Error(`All categories failed:\n${failures.join("\n")}`);
  }

  const newCount = [...newProductsByCategory.values()].reduce((sum, products) => sum + products.length, 0);

  if (baseline && !dryRun) {
    await saveStoredState(storageConfig, mergeProducts(previousProducts, allCurrentProducts), previousPending);
    if (failures.length > 0) process.exitCode = 1;
    console.log(`Baseline saved: ${allCurrentProducts.length} products. Telegram message was not sent.`);
    return;
  }

  if (dryRun) {
    if (failures.length > 0) process.exitCode = 1;
    if (previousPending.length > 0) console.log(`Dry run: ${previousPending.length} previously queued alerts left unchanged.`);
    if (newCount === 0) {
      console.log("No new products.");
      return;
    }

    console.log(`Dry run: ${newCount} new products found. Telegram message was not sent.`);
    for (const [sourceName, products] of newProductsByCategory) {
      for (const product of products) {
        console.log(`[${sourceName}] ${product.name} ${product.price ?? ""} ${product.available === false ? "sold out" : "available"} ${product.url}`);
      }
    }
    return;
  }

  // Persist the queue before sending, including products that may leave the store feed.
  // Preserve prior ordering; one poison message must not block unrelated alerts.
  let pending = [...previousPending];
  for (const product of [...newProductsByCategory.values()].flat()) {
    if (!hasSeenProduct(product, pending)) pending.push(product);
  }
  let products = previousProducts;

  if (newCount > 0) {
    await saveStoredState(storageConfig, products, pending);
    console.log(`Alert queue saved: ${pending.length} pending.`);
  }
  if (pending.length === 0) {
    console.log("No new products.");
  }

  let sent = 0;
  for (const product of pending.slice(0, 30)) {
    try {
      await sendProductNotification(product);
    } catch (error) {
      console.error(`Telegram delivery failed [${product.category} / ${product.id ?? "no id"}]: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
      if (error instanceof TelegramRejection && [401, 403, 429].includes(error.status)) break;
      continue;
    }

    const remaining = pending.filter((other) => !productsMatch(other, product));
    const acknowledged = mergeProducts(products, [product]);
    try {
      await saveStoredState(storageConfig, acknowledged, remaining);
    } catch (error) {
      // Stop rather than sending more alerts whose successful delivery might not be durable.
      throw new Error(`Telegram accepted [${product.category} / ${product.id ?? "no id"}], but delivery checkpoint failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    pending = remaining;
    products = acknowledged;
    sent++;
  }

  if (sent > 0) console.log(`Sent Telegram notifications for ${sent} new products.`);
  if (pending.length > 0) console.log(`Alerts still pending: ${pending.length}.`);
  if (failures.length > 0) process.exitCode = 1;
}

function mergeProducts(previousProducts: Product[], currentProducts: Product[]): Product[] {
  const merged: Product[] = [];

  for (const product of [...previousProducts, ...currentProducts]) {
    const existingIndex = merged.findIndex((existing) => productsMatch(product, existing));
    if (existingIndex >= 0) {
      merged[existingIndex] = product;
    } else {
      merged.push(product);
    }
  }

  return merged.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
}

function hasSeenProduct(product: Product, previousProducts: Product[]): boolean {
  return previousProducts.some((previous) => productsMatch(product, previous));
}

function productsMatch(a: Product, b: Product): boolean {
  const sameId = Boolean(a.category === b.category && a.id && b.id && a.id === b.id);
  const sameUrl = normalizeForCompare(a.url) === normalizeForCompare(b.url);
  return sameId || sameUrl;
}

function normalizeForCompare(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.searchParams.sort();
    return parsed.toString();
  } catch {
    return url;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
