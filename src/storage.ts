import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Product, StoredData } from "./types.ts";

type StorageConfig = {
  dataFile: string;
  supabaseUrl?: string;
  supabaseServiceRoleKey?: string;
  supabaseStorageBucket: string;
  supabaseStorageObject: string;
};

function parseState(parsed: unknown): StoredData {
  if (Array.isArray(parsed)) return { updatedAt: "", products: parsed, pending: [] };
  if (parsed === null || typeof parsed !== "object") throw new Error("Alert state is not a JSON object");
  const { updatedAt, products, pending } = parsed as Partial<StoredData>;
  if (!Array.isArray(products) || (pending !== undefined && !Array.isArray(pending))) {
    throw new Error("Alert state has invalid products or pending data");
  }
  return { updatedAt: updatedAt ?? "", products, pending: pending ?? [] };
}

export async function loadStoredState(config: StorageConfig): Promise<StoredData> {
  if (!isSupabaseConfigured(config)) {
    try {
      return parseState(JSON.parse(await readFile(config.dataFile, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  } else {
    // Do not fail the run on the optional database heartbeat.
    try {
      const status = await supabaseFetch(config, "heartbeat", `${baseUrl(config)}/rest/v1/buckets?select=id&limit=1`, {
        method: "GET",
        headers: { "accept-profile": "storage" }
      }, 1);
      if (!status.ok) console.warn(`Supabase database heartbeat failed: ${status.status}`);
      await status.body?.cancel();
    } catch (error) {
      console.warn(error instanceof Error ? error.message : "Supabase heartbeat failed");
    }
    const response = await supabaseFetch(config, "state read", objectUrl(config), { method: "GET" });
    if (response.ok) {
      bucketReady.add(config);
      return parseState(await response.json());
    }
    if (response.status !== 404 && !(response.status === 400 && (await response.text()).toLowerCase().includes("bucket not found"))) {
      throw new Error(`Supabase state read failed: HTTP ${response.status}`);
    }
  }
  return { updatedAt: "", products: [], pending: [] };
}

const bucketReady = new WeakSet<StorageConfig>();

export async function saveStoredState(config: StorageConfig, products: Product[], pending: Product[]): Promise<void> {
  const payload: StoredData = { updatedAt: new Date().toISOString(), products, pending };
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  if (!isSupabaseConfigured(config)) {
    await mkdir(dirname(config.dataFile), { recursive: true });
    const temp = `${config.dataFile}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, json, "utf8");
      await rename(temp, config.dataFile);
    } finally {
      await rm(temp, { force: true });
    }
    return;
  }

  if (!bucketReady.has(config)) {
    const response = await supabaseFetch(config, "bucket setup", `${baseUrl(config)}/storage/v1/bucket`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: config.supabaseStorageBucket, name: config.supabaseStorageBucket, public: false })
    });
    if (!response.ok && response.status !== 409 && !(response.status === 400 && (await response.text()).toLowerCase().includes("already"))) {
      throw new Error(`Supabase bucket setup failed: HTTP ${response.status}`);
    }
    bucketReady.add(config);
  }

  const response = await supabaseFetch(config, "state write", objectUrl(config), {
    method: "POST",
    headers: { "content-type": "application/json", "x-upsert": "true" },
    body: json
  });
  if (!response.ok) throw new Error(`Supabase state write failed: HTTP ${response.status}`);
  await response.body?.cancel().catch(() => undefined);
}

function isSupabaseConfigured(config: StorageConfig): boolean {
  if (Boolean(config.supabaseUrl) !== Boolean(config.supabaseServiceRoleKey)) {
    throw new Error("Both Supabase URL and service-role key must be configured");
  }
  return Boolean(config.supabaseUrl);
}

async function supabaseFetch(config: StorageConfig, operation: string, url: string, init: RequestInit, attempts = 3): Promise<Response> {
  const key = config.supabaseServiceRoleKey!;
  for (let attempt = 1; ; attempt++) {
    let response: Response | undefined;
    try {
      response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(8000),
        headers: { apikey: key, authorization: `Bearer ${key}`, ...init.headers }
      });
      if (attempt === attempts || !(response.status === 408 || response.status === 429 || response.status >= 500)) return response;
    } catch (error) {
      if (attempt === attempts) throw new Error(`Supabase ${operation} failed: ${error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network error"}`);
    }
    console.warn(`Supabase ${operation}: transient ${response ? `HTTP ${response.status}` : "network error"}, retrying (${attempt}/${attempts - 1})`);
    await response?.body?.cancel().catch(() => undefined);
    await delay(300 * 2 ** (attempt - 1));
  }
}

function baseUrl(config: StorageConfig): string {
  return config.supabaseUrl!.replace(/\/+$/, "");
}

function objectUrl(config: StorageConfig): string {
  return `${baseUrl(config)}/storage/v1/object/${encodeURIComponent(config.supabaseStorageBucket)}/${config.supabaseStorageObject.split("/").map(encodeURIComponent).join("/")}`;
}
