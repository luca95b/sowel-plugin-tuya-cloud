/**
 * Tuya's device sharing API, the one Home Assistant uses: QR login, signed and encrypted requests.
 * Ported from tuya/tuya-device-sharing-sdk (MIT).
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

/** The public identifiers of Home Assistant's integration: Tuya has no self-service way to get others. */
const CLIENT_ID = "HA_3y9q4ak7g4ephrvke";
const SCHEMA = "haauthorize";
const LOGIN = "https://apigw.iotbing.com/v1.0/m/life/home-assistant/qrcode/tokens";
export const REQUEST_TIMEOUT_MS = 20_000;
const EXPIRY_MARGIN_MS = 60_000;

/** What a login gives, kept whole in one setting. */
export interface Session {
  endpoint: string;
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
}

export function encodeSession(session: Session): string {
  return Buffer.from(JSON.stringify(session)).toString("base64");
}

export function decodeSession(code: string): Session | null {
  try {
    const s = JSON.parse(Buffer.from(code.trim(), "base64").toString("utf8")) as Session;
    const valid =
      typeof s.accessToken === "string" &&
      typeof s.refreshToken === "string" &&
      typeof s.expiresAt === "number" &&
      new URL(s.endpoint).protocol === "https:";
    return valid ? s : null;
  } catch {
    return null;
  }
}

/** One entry of a device's specification; `values` is JSON. */
export interface Spec {
  code: string;
  type: string;
  values: string;
}

export interface Status {
  code: string;
  value: unknown;
}

export interface TuyaDevice {
  id: string;
  name: string;
  category: string;
  product_name?: string;
  online: boolean;
  status: Status[];
}

/** How one numbered data point of the live messages maps to a status code. */
export interface DpRelation {
  dpId: number;
  statusFormat: string;
  valueConvert: string;
  enumMappingMap?: Record<string, { value?: unknown }>;
  supportLocal: boolean;
}

interface MqttAccess {
  url: string;
  clientId: string;
  username: string;
  password: string;
  /** Seconds. */
  expireTime: number;
}

interface MqttConfig extends MqttAccess {
  topic: { ownerId: { sub: string }; devId: { sub: string } };
}

export interface LiveMessage {
  protocol?: number;
  data?: {
    devId?: string;
    status?: Record<string, unknown>[];
    bizCode?: string;
    bizData?: { devId?: string };
  };
}

export interface LiveConfig extends MqttAccess {
  topics: string[];
}

/** What the plugin needs from Tuya, whichever way the user signs in. */
export interface Cloud {
  getDevices(): Promise<TuyaDevice[]>;
  getSpecifications(id: string): Promise<{ functions: Spec[]; status: Spec[] }>;
  /** Null when the device reports by status code; else its numbered data points. */
  getDpRelations(id: string): Promise<DpRelation[] | null>;
  /** `sum`: each value of the code is an increment, not a total. */
  getReportTypes(id: string): Promise<{ dp_code: string; report_type: string }[]>;
  /**
   * Absent when Tuya sends no live message: the devices are then read often, and after each order.
   * `byNumber`: per device id, whether its messages are numbered data points.
   */
  getLiveConfig?(byNumber: Map<string, boolean>): Promise<LiveConfig>;
  sendCommand(id: string, command: Status): Promise<void>;
}

export interface Reply {
  success?: boolean;
  code?: string | number;
  msg?: string;
  t?: number;
  result?: unknown;
}

const hmac = (key: string, text: string): string =>
  createHmac("sha256", key).update(text).digest("hex");

export function encrypt(text: string, secret: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-128-gcm", secret, nonce);
  return Buffer.concat([nonce, cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

export function decrypt(data: string, secret: string): string {
  const raw = Buffer.from(data, "base64");
  const decipher = createDecipheriv("aes-128-gcm", secret, raw.subarray(0, 12), { authTagLength: 16 });
  decipher.setAuthTag(raw.subarray(-16));
  return Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString("utf8");
}

export function requestKeys(requestId: string, refreshToken: string): { hashKey: string; secret: string } {
  const hashKey = createHash("md5").update(requestId + refreshToken).digest("hex");
  return { hashKey, secret: hmac(requestId, hashKey).slice(0, 16) };
}

export async function readReply(res: Response): Promise<Reply> {
  if (!res.ok) throw new Error(`Tuya answered HTTP ${res.status}`);
  return (await res.json()) as Reply;
}

export async function requestQrToken(userCode: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const query = new URLSearchParams({ clientid: CLIENT_ID, usercode: userCode, schema: SCHEMA });
  const reply = await readReply(
    await fetchFn(`${LOGIN}?${query}`, { method: "POST", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
  );
  if (!reply.success) throw new Error(`Tuya refuses the user code: ${reply.msg ?? reply.code}`);
  return (reply.result as { qrcode: string }).qrcode;
}

/** Null until the QR code is scanned and approved in the app. */
export async function loginResult(
  token: string,
  userCode: string,
  fetchFn: typeof fetch = fetch,
): Promise<Session | null> {
  const query = new URLSearchParams({ clientid: CLIENT_ID, usercode: userCode });
  const reply = await readReply(
    await fetchFn(`${LOGIN}/${encodeURIComponent(token)}?${query}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }),
  );
  if (!reply.success) return null;
  const r = reply.result as {
    endpoint: string;
    access_token: string;
    refresh_token: string;
    expire_time: number;
  };
  return {
    endpoint: r.endpoint,
    accessToken: r.access_token,
    refreshToken: r.refresh_token,
    expiresAt: (reply.t ?? Date.now()) + r.expire_time * 1000,
  };
}

export class TuyaClient implements Cloud {
  private homes: string[] = [];
  private refreshing: Promise<void> | null = null;

  constructor(
    private session: Session,
    private readonly onSession: (session: Session) => void,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async getDevices(): Promise<TuyaDevice[]> {
    const homes = (await this.call("GET", "/v1.0/m/life/users/homes")) as { ownerId: unknown }[];
    this.homes = homes.map((home) => String(home.ownerId));
    const devices: TuyaDevice[] = [];
    for (const homeId of this.homes) {
      devices.push(
        ...((await this.call("GET", "/v1.0/m/life/ha/home/devices", { query: { homeId } })) as TuyaDevice[]),
      );
    }
    return devices;
  }

  async getSpecifications(id: string): Promise<{ functions: Spec[]; status: Spec[] }> {
    return (await this.call("GET", `/v1.1/m/life/${id}/specifications`)) as {
      functions: Spec[];
      status: Spec[];
    };
  }

  async getDpRelations(id: string): Promise<DpRelation[] | null> {
    const { dpStatusRelationDTOS: relations } = (await this.call(
      "GET",
      `/v1.0/m/life/devices/${id}/status`,
    )) as { dpStatusRelationDTOS: DpRelation[] };
    if (relations.some((r) => !r.supportLocal)) return null;
    const custom = await this.call("GET", `/v1.0/m/life/ha/${id}/code/custom-type`);
    return String(custom).toLowerCase() === "true" ? null : relations;
  }

  async getReportTypes(id: string): Promise<{ dp_code: string; report_type: string }[]> {
    return ((await this.call("GET", `/v1.0/m/life/ha/${id}/dp-report-types`)) ?? []) as {
      dp_code: string;
      report_type: string;
    }[];
  }

  async getLiveConfig(byNumber: Map<string, boolean>): Promise<LiveConfig> {
    const { topic, ...access } = (await this.call("POST", "/v1.0/m/life/ha/access/config", {
      body: { linkId: `sowel.${randomUUID()}` },
    })) as MqttConfig;
    const topics = [
      ...this.homes.map((home) => topic.ownerId.sub.replace("{ownerId}", home)),
      ...[...byNumber].map(([id, numbered]) => topic.devId.sub.replace("{devId}", id) + (numbered ? "/pen" : "/sta")),
    ];
    return { ...access, topics };
  }

  async sendCommand(id: string, command: Status): Promise<void> {
    await this.call("POST", `/v1.1/m/thing/${id}/commands`, { body: { commands: [command] } });
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    payload: { query?: Record<string, unknown>; body?: Record<string, unknown> } = {},
  ): Promise<unknown> {
    if (Date.now() > this.session.expiresAt - EXPIRY_MARGIN_MS) {
      // One refresh at a time: it voids the previous tokens.
      this.refreshing ??= this.refresh().finally(() => {
        this.refreshing = null;
      });
      await this.refreshing;
    }
    return (await this.send(method, path, payload)).result;
  }

  private async refresh(): Promise<void> {
    const reply = await this.send("GET", `/v1.0/m/token/${this.session.refreshToken}`, {});
    const r = reply.result as { accessToken: string; refreshToken: string; expireTime: number };
    this.session = {
      ...this.session,
      accessToken: r.accessToken,
      refreshToken: r.refreshToken,
      expiresAt: (reply.t ?? Date.now()) + r.expireTime * 1000,
    };
    this.onSession(this.session);
  }

  private async send(
    method: string,
    path: string,
    { query, body }: { query?: Record<string, unknown>; body?: Record<string, unknown> },
  ): Promise<Reply> {
    const requestId = randomUUID();
    const { hashKey, secret } = requestKeys(requestId, this.session.refreshToken);
    const queryData = query ? encrypt(JSON.stringify(query), secret) : "";
    const bodyData = body ? encrypt(JSON.stringify(body), secret) : "";
    const signed: Record<string, string> = {
      "X-appKey": CLIENT_ID,
      "X-requestId": requestId,
      "X-time": String(Date.now()),
      "X-token": this.session.accessToken,
    };
    const signText =
      Object.entries(signed)
        .map(([name, value]) => `${name}=${value}`)
        .join("||") +
      queryData +
      bodyData;

    const res = await this.fetchFn(
      `${this.session.endpoint}${path}${query ? `?${new URLSearchParams({ encdata: queryData })}` : ""}`,
      {
        method,
        headers: {
          ...signed,
          "X-sid": "",
          "X-sign": hmac(hashKey, signText),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify({ encdata: bodyData }) } : {}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    const reply = await readReply(res);
    // The path may hold a token or a device id: it stays out of the message.
    if (!reply.success) throw new Error(`Tuya refuses the request: ${reply.msg ?? ""} (${reply.code})`);
    if (typeof reply.result === "string" && reply.result) {
      const text = decrypt(reply.result, secret);
      try {
        reply.result = JSON.parse(text);
      } catch {
        reply.result = text;
      }
    }
    return reply;
  }
}
