/**
 * Tuya's official OpenAPI, with the user's own cloud project (Access ID and Access Secret).
 * No live messages: Tuya refuses them for the linked app account (1106), and with the project's own
 * user the connection opens but stays silent.
 * Signature: https://developer.tuya.com/en/docs/iot/singnature?id=Ka43a5mtx1gsc
 */

import { createHash, createHmac } from "node:crypto";
import {
  REQUEST_TIMEOUT_MS,
  readReply,
  type Cloud,
  type Reply,
  type Spec,
  type Status,
  type TuyaDevice,
} from "./tuya-client.js";

/** Tuya's data centers: a project only sees the accounts of its own. */
const HOSTS: Record<string, string> = {
  eu: "openapi.tuyaeu.com",
  "eu-w": "openapi-weaz.tuyaeu.com",
  us: "openapi.tuyaus.com",
  "us-e": "openapi-ueaz.tuyaus.com",
  in: "openapi.tuyain.com",
  sg: "openapi-sg.iotbing.com",
  cn: "openapi.tuyacn.com",
};
const TOKEN_PATH = "/v1.0/token";
const TOKEN_INVALID = 1010;
const EXPIRY_MARGIN_MS = 60_000;

export interface Project {
  accessId: string;
  accessSecret: string;
  host: string;
}

/** Null when the data center is unknown. */
export function hostOf(region: string): string | null {
  return HOSTS[region.trim().toLowerCase()] ?? null;
}

/** `url`: path and query, the query sorted by name and not encoded. */
export function sign(project: Project, token: string, t: string, method: string, url: string, body = ""): string {
  const digest = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", project.accessSecret)
    .update(`${project.accessId}${token}${t}${method}\n${digest}\n\n${url}`)
    .digest("hex")
    .toUpperCase();
}

export class DeveloperClient implements Cloud {
  private token = "";
  private expiresAt = 0;
  private pending: Promise<void> | null = null;

  constructor(
    private readonly project: Project,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async getDevices(): Promise<TuyaDevice[]> {
    const devices: TuyaDevice[] = [];
    let next: string | undefined;
    do {
      const page = (await this.call("GET", "/v1.0/iot-01/associated-users/devices", {
        query: { ...(next ? { last_row_key: next } : {}), size: "50" },
      })) as { devices?: TuyaDevice[]; has_more?: boolean; last_row_key?: string };
      devices.push(...(page.devices ?? []));
      next = page.has_more ? page.last_row_key : undefined;
    } while (next);
    return devices;
  }

  async getSpecifications(id: string): Promise<{ functions: Spec[]; status: Spec[] }> {
    const specs = (await this.call("GET", `/v1.0/iot-03/devices/${id}/specification`)) as {
      functions?: Spec[];
      status?: Spec[];
    };
    return { functions: specs.functions ?? [], status: specs.status ?? [] };
  }

  /** This API reports by status code. */
  async getDpRelations(): Promise<null> {
    return null;
  }

  /** shortcut: none known here, so the energy counter stays generic until this API is seen to tell its type. */
  async getReportTypes(): Promise<[]> {
    return [];
  }

  async sendCommand(id: string, command: Status): Promise<void> {
    await this.call("POST", `/v1.0/iot-03/devices/${id}/commands`, { body: { commands: [command] } });
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    payload: { query?: Record<string, string>; body?: Record<string, unknown> } = {},
  ): Promise<unknown> {
    await this.ensureToken();
    const used = this.token;
    let reply = await this.send(method, path, payload);
    // Another program using the same project can void the token.
    if (!reply.success && Number(reply.code) === TOKEN_INVALID) {
      if (this.token === used) this.expiresAt = 0;
      await this.ensureToken();
      reply = await this.send(method, path, payload);
    }
    return this.resultOf(reply);
  }

  private async ensureToken(): Promise<void> {
    if (Date.now() < this.expiresAt - EXPIRY_MARGIN_MS) return;
    this.pending ??= this.login().finally(() => {
      this.pending = null;
    });
    await this.pending;
  }

  private async login(): Promise<void> {
    const reply = await this.send("GET", TOKEN_PATH, { query: { grant_type: "1" } });
    const r = this.resultOf(reply) as { access_token: string; expire_time: number };
    this.token = r.access_token;
    this.expiresAt = Date.now() + r.expire_time * 1000;
  }

  private resultOf(reply: Reply): unknown {
    // The path may hold a device id: it stays out of the message.
    if (!reply.success) throw new Error(`Tuya refuses the request: ${reply.msg ?? ""} (${reply.code})`);
    return reply.result;
  }

  private async send(
    method: string,
    path: string,
    { query, body }: { query?: Record<string, string>; body?: Record<string, unknown> },
  ): Promise<Reply> {
    const token = path === TOKEN_PATH ? "" : this.token;
    const t = String(Date.now());
    const text = body ? JSON.stringify(body) : "";
    const sorted = Object.entries(query ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
    const plain = sorted.map(([name, value]) => `${name}=${value}`).join("&");
    const res = await this.fetchFn(
      `https://${this.project.host}${path}${query ? `?${new URLSearchParams(sorted)}` : ""}`,
      {
        method,
        headers: {
          client_id: this.project.accessId,
          sign: sign(this.project, token, t, method, query ? `${path}?${plain}` : path, text),
          sign_method: "HMAC-SHA256",
          t,
          ...(token ? { access_token: token } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: text } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    return readReply(res);
  }
}
