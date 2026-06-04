import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import type {
  AccountRecord,
  GatewayConfig,
  GetUpdatesResponse,
  QRCodeResponse,
  QRStatusResponse,
  WeixinMessage,
} from "./types.js";

export interface LoginResult {
  accountId: string;
  token: string;
  baseUrl?: string;
}

export class WeixinAuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WeixinAuthExpiredError";
  }
}

export function isWeixinAuthExpiredError(error: unknown): boolean {
  if (error instanceof WeixinAuthExpiredError) return true;
  return error instanceof Error && isAuthExpiredMessage(error.message);
}

export class WeixinClient {
  constructor(
    private readonly config: GatewayConfig,
    private readonly account?: AccountRecord,
  ) {}

  async getQRCode(): Promise<QRCodeResponse> {
    return this.request<QRCodeResponse>("get_bot_qrcode", {
      method: "GET",
      auth: false,
      query: { bot_type: "3" },
    });
  }

  async pollLogin(qrcode: string, timeoutMs = 180_000): Promise<LoginResult> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const status = await this.request<QRStatusResponse>("get_qrcode_status", {
        method: "GET",
        auth: false,
        query: { qrcode },
        headers: { "iLink-App-ClientVersion": "1" },
      });
      const token = status.bot_token || status.ilink_bot_token;
      const accountId = status.ilink_bot_id || status.ilink_user_id || status.account_id;
      if (token && accountId) {
        return {
          accountId,
          token,
          baseUrl: status.base_url || status.baseurl,
        };
      }
      if (status.errcode && status.errcode !== 0) {
        throw new Error(status.errmsg || `QR login failed: ${status.errcode}`);
      }
      await sleep(2000);
    }
    throw new Error("QR login timed out.");
  }

  async getUpdates(): Promise<GetUpdatesResponse> {
    if (!this.account) throw new Error("getUpdates requires an account.");
    return this.request<GetUpdatesResponse>("getupdates", {
      method: "POST",
      body: {
        base_info: baseInfo(),
        get_updates_buf: this.account.getUpdatesBuf ?? "",
      },
    });
  }

  async sendText(peerId: string, text: string, contextToken?: string): Promise<void> {
    if (!this.account) throw new Error("sendText requires an account.");
    await this.request("sendmessage", {
      method: "POST",
      body: {
        base_info: baseInfo(),
        msg: {
          from_user_id: "",
          to_user_id: peerId,
          client_id: `clawgw-${Date.now()}-${randomUUID()}`,
          message_type: 2,
          message_state: 2,
          context_token: contextToken,
          item_list: [
            {
              type: 1,
              text_item: { text },
            },
          ],
        },
      },
    });
  }

  async sendTyping(peerId: string, active: boolean, contextToken?: string): Promise<void> {
    if (!this.account) throw new Error("sendTyping requires an account.");
    const config = await this.request<{ typing_ticket?: string }>("getconfig", {
      method: "POST",
      body: {
        base_info: baseInfo(),
        ilink_user_id: peerId,
        context_token: contextToken,
      },
    });
    if (!config.typing_ticket) throw new Error("iLink getconfig did not return typing_ticket.");
    await this.request("sendtyping", {
      method: "POST",
      body: {
        base_info: baseInfo(),
        ilink_user_id: peerId,
        context_token: contextToken,
        typing_ticket: config.typing_ticket,
        status: active ? 1 : 2,
      },
    });
  }

  private async request<T = unknown>(
    endpoint: string,
    options: { method: "GET" | "POST"; body?: unknown; auth?: boolean; query?: Record<string, string>; headers?: Record<string, string> },
  ): Promise<T> {
    const url = new URL(endpointUrl(this.config, endpoint, this.account));
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": this.config.botAgent,
      ...options.headers,
    };
    if (options.auth !== false) {
      const token = this.account?.token;
      if (!token) throw new Error("Missing iLink bot token.");
      headers.authorizationtype = "ilink_bot_token";
      headers.authorization = `Bearer ${token}`;
      headers["x-wechat-uin"] = randomWechatUin();
    }
    const response = await fetch(url, {
      method: options.method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    if (!response.ok) {
      const message = `iLink ${endpoint} failed: HTTP ${response.status} ${text.slice(0, 300)}`;
      if (isAuthExpiredStatus(response.status) || isAuthExpiredMessage(message)) {
        throw new WeixinAuthExpiredError(message);
      }
      throw new Error(message);
    }
    if (!text.trim()) return {} as T;
    const parsed = JSON.parse(text) as T & { ret?: number; errcode?: number; err_msg?: string; errmsg?: string };
    const code = parsed.errcode ?? parsed.ret;
    if (typeof code === "number" && code !== 0 && endpoint !== "get_qrcode_status") {
      const message = parsed.errmsg || parsed.err_msg || `iLink ${endpoint} returned ${code}`;
      if (isAuthExpiredCode(code) || isAuthExpiredMessage(message)) {
        throw new WeixinAuthExpiredError(message);
      }
      throw new Error(message);
    }
    return parsed as T;
  }
}

export function extractPeerId(message: WeixinMessage): string {
  return message.group_id || message.from_user_id || message.session_id || "default";
}

export function extractText(message: WeixinMessage): string | undefined {
  const parts: string[] = [];
  for (const item of message.item_list ?? []) {
    if (item.text_item?.text) parts.push(item.text_item.text);
    else if (item.voice_item?.text) parts.push(item.voice_item.text);
  }
  return parts.join("\n").trim() || undefined;
}

function endpointUrl(config: GatewayConfig, endpoint: string, account?: AccountRecord): string {
  const base = (account?.baseUrl || config.baseUrl).replace(/\/+$/, "");
  const prefix = config.endpointPrefix.replace(/^\/+|\/+$/g, "");
  return `${base}/${prefix}/${endpoint}`;
}

function baseInfo(): { channel_version: string } {
  return { channel_version: "1.0.0" };
}

function randomWechatUin(): string {
  const value = Math.floor(Math.random() * 2 ** 32).toString();
  return Buffer.from(value, "utf8").toString("base64");
}

function isAuthExpiredStatus(status: number): boolean {
  return status === 401 || status === 403;
}

function isAuthExpiredCode(code: number): boolean {
  return [
    401,
    403,
    40001,
    40014,
    41001,
    42001,
    42007,
    61023,
  ].includes(code);
}

function isAuthExpiredMessage(message: string): boolean {
  return /(?:401|403|unauthori[sz]ed|forbidden|token|auth|credential|expired|expire|invalid|\u767b\u5f55\u6001|\u767b\u5f55\u5df2\u8fc7\u671f|\u672a\u767b\u5f55|\u91cd\u65b0\u767b\u5f55|\u8fc7\u671f|\u5931\u6548|\u672a\u6388\u6743|\u51ed\u8bc1)/i.test(
    message,
  );
}
