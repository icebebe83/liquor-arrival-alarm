import type { Product } from "./types.ts";
import { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } from "./config.ts";

export class TelegramRejection extends Error {
  status: number;

  constructor(method: string, status: number) {
    super(`Telegram ${method} rejected: HTTP/API ${status}`);
    this.status = status;
  }
}

export async function sendProductNotification(product: Product): Promise<void> {
  const token = TELEGRAM_BOT_TOKEN;
  const chatId = TELEGRAM_CHAT_ID;
  if (!token || !chatId) throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required");

  const text = `🥃 New ${product.category} Arrival\n\n${formatProductMessage(product)}`;
  if (product.imageUrl && text.length <= 1024) {
    try {
      await sendTelegram(token, "sendPhoto", { chat_id: chatId, photo: product.imageUrl, caption: text });
      return;
    } catch (error) {
      // Fall back only after a definitive media rejection, not an ambiguous timeout.
      if (!(error instanceof TelegramRejection && error.status === 400)) throw error;
      console.warn("Telegram photo rejected; trying a text alert.");
    }
  }
  await sendTelegram(token, "sendMessage", { chat_id: chatId, disable_web_page_preview: true, text });
}

export function formatProductMessage(product: Product): string {
  return [
    `상품명: ${product.name}`,
    `가격: ${product.price ?? "-"}`,
    `상태: ${product.available === false ? "Sold out" : "Available"}`,
    `링크: ${product.url}`
  ].join("\n");
}

async function sendTelegram(token: string, method: "sendMessage" | "sendPhoto", payload: object): Promise<void> {
  let response: Response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network error";
    throw new Error(`Telegram ${method} failed: ${reason}; delivery unconfirmed`);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new TelegramRejection(method, response.status);
  }
  let result: { ok?: boolean; error_code?: number; result?: { message_id?: number } };
  try {
    result = await response.json() as typeof result;
  } catch {
    throw new Error(`Telegram ${method} returned unreadable JSON; delivery unconfirmed`);
  }
  if (result?.ok === false) throw new TelegramRejection(method, result.error_code ?? response.status);
  if (result?.ok !== true || !Number.isInteger(result.result?.message_id)) {
    throw new Error(`Telegram ${method} did not confirm a message ID; delivery unconfirmed`);
  }
}
