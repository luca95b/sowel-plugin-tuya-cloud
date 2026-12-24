/**
 * Sowel plugin: Tuya / Smart Life devices through the Tuya cloud, the way Home Assistant does it.
 *
 * All devices are read at start, at each reconnection and every ten minutes; changes come over MQTT.
 */

import { connect, type IClientOptions, type MqttClient } from "mqtt";
import { DeviceMap, stepFrom, type DiscoveredData, type DiscoveredOrder } from "./mapping.js";
import type { PlugReadings } from "./plug.js";
import { TuyaClient, decodeSession, encodeSession, type MqttConfig, type TuyaDevice } from "./tuya-client.js";

interface Logger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
  debug(obj: Record<string, unknown>, msg: string): void;
}

interface PluginDeps {
  logger: Logger;
  eventBus: { emit(event: { type: string; integrationId?: string }): void };
  settingsManager: { get(key: string): string | undefined; set(key: string, value: string): void };
  deviceManager: {
    upsertFromDiscovery(
      integrationId: string,
      source: string,
      device: {
        friendlyName: string;
        manufacturer?: string;
        model?: string;
        data: DiscoveredData[];
        orders: DiscoveredOrder[];
      },
    ): void;
    updateDeviceData(
      integrationId: string,
      sourceId: string,
      data: Record<string, unknown>,
      sourceTimestamp?: number,
    ): void;
    updateDeviceStatus(integrationId: string, sourceId: string, status: "online" | "offline"): void;
  };
  pluginDir: string;
}

type IntegrationStatus = "connected" | "disconnected" | "not_configured" | "error";

interface IntegrationSettingDef {
  key: string;
  label: string;
  type: "text" | "password" | "number" | "boolean";
  required: boolean;
}

const INTEGRATION_ID = "tuya_cloud";
const PREFIX = `integration.${INTEGRATION_ID}.`;
const RESYNC_EVERY_MS = 10 * 60_000;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
/** Failed connections in a row before the devices are shown offline (about 35 s). */
const OFFLINE_AFTER = 3;
/** A device may echo an order before it settles on the value it really applies. */
const SETTLE_MS = 10_000;

/** Mirrored in manifest.json. */
const SETTINGS: IntegrationSettingDef[] = [
  { key: "session", label: "Session code", type: "password", required: true },
];

interface Known {
  /** Sowel's source id: the first name seen, kept when the device is renamed in the app. */
  sourceId: string;
  map: DeviceMap;
  plug: PlugReadings;
  model: string;
  online: boolean;
  /** Last value of each setpoint, and the orders waiting for theirs. */
  reported: Map<string, unknown>;
  settling: Map<string, NodeJS.Timeout>;
}

export type MqttConnect = (url: string, options: IClientOptions) => MqttClient;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}

class TuyaCloudPlugin {
  readonly id = INTEGRATION_ID;
  readonly name = "Tuya (cloud)";
  readonly description = "Tuya and Smart Life devices through the Tuya cloud";
  readonly icon = "Plug";

  private readonly devices = new Map<string, Known>();
  private homes: string[] = [];
  private client: TuyaClient | null = null;
  private stopper: AbortController | null = null;
  private status: IntegrationStatus = "disconnected";
  private detail: string | null = null;

  constructor(
    private readonly deps: PluginDeps,
    private readonly fetchFn?: typeof fetch,
    private readonly connectFn: MqttConnect = connect,
  ) {}

  getStatus(): IntegrationStatus {
    return this.isConfigured() ? this.status : "not_configured";
  }

  getStatusDetail(): string | null {
    return this.detail;
  }

  isConfigured(): boolean {
    return Boolean(this.get("session"));
  }

  getSettingsSchema(): IntegrationSettingDef[] {
    return SETTINGS;
  }

  async start(): Promise<void> {
    if (this.stopper) await this.stop();
    if (!this.isConfigured()) return;
    const session = decodeSession(this.get("session") ?? "");
    if (!session) {
      this.setStatus("error", "The session code is not valid. Run the login command again");
      return;
    }
    const stopper = new AbortController();
    this.stopper = stopper;
    this.client = new TuyaClient(
      session,
      // A client replaced meanwhile must not overwrite a newer session.
      (next) => {
        if (this.stopper === stopper) this.deps.settingsManager.set(`${PREFIX}session`, encodeSession(next));
      },
      this.fetchFn,
    );
    void this.run(this.client, stopper.signal);
    this.deps.logger.info({}, "Tuya cloud plugin started");
  }

  async stop(): Promise<void> {
    this.stopper?.abort();
    this.stopper = null;
    this.client = null;
    for (const known of this.devices.values()) known.settling.forEach((timer) => clearTimeout(timer));
    this.devices.clear();
    this.setStatus("disconnected", null);
    this.deps.logger.info({}, "Tuya cloud plugin stopped");
  }

  async refresh(): Promise<void> {
    if (this.client && this.stopper) await this.readAll(this.client, this.stopper.signal);
  }

  async executeOrder(device: { sourceDeviceId: string }, orderKey: string, value: unknown): Promise<void> {
    const entry = [...this.devices].find(([, known]) => known.sourceId === device.sourceDeviceId);
    if (!entry || !this.client) throw new Error(`Tuya device ${device.sourceDeviceId} is not available`);
    const [id, known] = entry;
    if (!known.online) throw new Error(`Tuya device ${known.sourceId} is offline`);
    const command = known.map.encode(orderKey, value);
    await this.client.sendCommand(id, command);
    if (known.map.isSetpoint(orderKey)) {
      this.watchSetpoint(id, known, orderKey, known.map.decode([command])[orderKey]);
    }
  }

  /** Compares what a setpoint settles on with what was sent, to learn the device's real step. */
  private watchSetpoint(id: string, known: Known, key: string, sent: unknown): void {
    clearTimeout(known.settling.get(key));
    const settle = (): void => {
      known.settling.delete(key);
      // A device says nothing when the value it cuts to is the one it had: its last value counts.
      const settled = known.reported.get(key);
      if (this.status !== "connected" || !known.online) return;
      if (typeof sent !== "number" || typeof settled !== "number") return;
      const step = stepFrom(sent, settled);
      if (step !== null) this.setStep(id, known, key, step);
    };
    known.settling.set(key, setTimeout(settle, SETTLE_MS));
  }

  private setStep(id: string, known: Known, key: string, step: number | null): void {
    try {
      known.map.learnStep(key, step);
      this.deps.settingsManager.set(`${PREFIX}step.${id}.${key}`, step === null ? "" : String(step));
      this.declare(known);
      this.deps.logger.info({ device: known.sourceId, key, step }, "Tuya setpoint step learned from the device");
    } catch (err) {
      this.deps.logger.error({ err }, "Could not update the step of a Tuya setpoint");
    }
  }

  private async run(client: TuyaClient, signal: AbortSignal): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      try {
        await this.readAll(client, signal);
        const config = await client.getMqttConfig();
        if (signal.aborted) return;
        await this.listen(client, config, signal, () => {
          failures = 0;
          this.setStatus("connected", this.devices.size === 0 ? "No device in this Tuya account" : null);
        });
      } catch (err) {
        if (signal.aborted) return;
        failures++;
        const reason = err instanceof Error ? err.message : String(err);
        this.deps.logger.warn({ err, failures }, "Tuya connection lost, retrying");
        this.setStatus("disconnected", `${reason}. If it lasts, run the login command again`);
        if (failures >= OFFLINE_AFTER) this.setAllOffline();
        await sleep(Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS), signal);
      }
    }
  }

  /** Resolves when the credentials are about to expire, rejects when the connection is lost. */
  private listen(
    client: TuyaClient,
    config: MqttConfig,
    signal: AbortSignal,
    onReady: () => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const mqtt = this.connectFn(config.url.replace(/^ssl:/, "mqtts:"), {
        clientId: config.clientId,
        username: config.username,
        password: config.password,
        // The credentials are for one connection: a new one asks for others.
        reconnectPeriod: 0,
      });
      const end = (err?: Error): void => {
        clearTimeout(expiry);
        clearInterval(resync);
        signal.removeEventListener("abort", onAbort);
        mqtt.end(true);
        if (err) reject(err);
        else resolve();
      };
      const onAbort = (): void => end();
      const expiry = setTimeout(end, Math.max(60, config.expireTime - 60) * 1000);
      const resync = setInterval(() => {
        const before = this.devices.size;
        this.readAll(client, signal).then(
          // A new device needs its topic: connect again.
          () => this.devices.size > before && end(),
          (err: unknown) => this.deps.logger.warn({ err }, "Could not read the Tuya devices"),
        );
      }, RESYNC_EVERY_MS);
      signal.addEventListener("abort", onAbort);

      mqtt.on("connect", () => {
        const topics = [
          ...this.homes.map((home) => config.topic.ownerId.sub.replace("{ownerId}", home)),
          ...[...this.devices].map(
            ([id, known]) =>
              config.topic.devId.sub.replace("{devId}", id) + (known.map.reportsByNumber ? "/pen" : "/sta"),
          ),
        ];
        mqtt.subscribe(topics, (err) => (err ? end(err) : onReady()));
      });
      mqtt.on("message", (_topic, payload) => this.onMessage(payload));
      mqtt.on("error", (err) => end(err));
      mqtt.on("close", () => end(new Error("Tuya closed the live connection")));
    });
  }

  private onMessage(payload: Buffer): void {
    try {
      const { protocol, data } = JSON.parse(payload.toString("utf8")) as {
        protocol?: number;
        data?: {
          devId?: string;
          status?: Record<string, unknown>[];
          bizCode?: string;
          bizData?: { devId?: string };
        };
      };
      if (protocol === 4) {
        const known = this.devices.get(data?.devId ?? "");
        if (known) this.onLive(data?.devId ?? "", known, data?.status ?? []);
      } else if (protocol === 20 && (data?.bizCode === "online" || data?.bizCode === "offline")) {
        const known = this.devices.get(data.bizData?.devId ?? "");
        if (known) this.setOnline(known, data.bizCode === "online");
      }
    } catch (err) {
      this.deps.logger.error({ err }, "Unreadable Tuya message");
    }
  }

  private onLive(id: string, known: Known, items: Record<string, unknown>[]): void {
    const { energy, ...data } = known.map.decodeLive(items);
    this.onReport(id, known, known.plug.live(data));
    if (typeof energy !== "number") return;
    const sent = Math.max(0, ...items.map((item) => Number(item.t) || 0));
    const start = known.plug.energyWindow(sent > 0 && sent <= Date.now() ? sent : Date.now());
    if (start !== null) this.publish(known, { energy }, start);
  }

  private onReport(id: string, known: Known, data: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(data)) {
      if (!known.map.isSetpoint(key)) continue;
      known.reported.set(key, value);
      if (!known.settling.has(key) && known.map.contradictsStep(key, value)) this.setStep(id, known, key, null);
    }
    this.publish(known, data);
  }

  private async readAll(client: TuyaClient, signal: AbortSignal): Promise<void> {
    const homes = await client.getHomes();
    const seen = new Set<string>();
    for (const home of homes) {
      for (const device of await client.getDevices(home)) {
        const known = this.devices.get(device.id) ?? (await this.discover(client, device));
        if (signal.aborted) return;
        this.devices.set(device.id, known);
        seen.add(device.id);
        // Sowel marks a device online when it receives data: none for one that is offline.
        if (device.online) {
          // The last energy increment is there too, already counted.
          const { energy: _counted, ...data } = known.map.decode(device.status);
          this.onReport(device.id, known, known.plug.reread(data));
        }
        this.setOnline(known, device.online);
      }
    }
    this.homes = homes;
    for (const [id, known] of this.devices) {
      if (seen.has(id)) continue;
      this.setOnline(known, false);
      this.devices.delete(id);
    }
  }

  private async discover(client: TuyaClient, device: TuyaDevice): Promise<Known> {
    const specs = await client.getSpecifications(device.id);
    const relations = await client.getDpRelations(device.id);
    const types = await client.getReportTypes(device.id);
    const increments = new Set(types.filter((r) => r.report_type === "sum").map((r) => r.dp_code));
    const map = new DeviceMap(device.category, specs, relations, increments);
    for (const { key } of map.orders) {
      const step = Number(this.get(`step.${device.id}.${key}`));
      if (step > 0) map.learnStep(key, step);
    }
    const known: Known = {
      sourceId: this.sourceIdOf(device),
      map,
      plug: map.plugReadings(),
      model: device.product_name || device.category,
      online: device.online,
      reported: new Map(),
      settling: new Map(),
    };
    this.declare(known);
    return known;
  }

  private declare({ sourceId, model, map }: Known): void {
    this.deps.deviceManager.upsertFromDiscovery(INTEGRATION_ID, INTEGRATION_ID, {
      friendlyName: sourceId,
      manufacturer: "Tuya",
      model,
      data: map.data,
      orders: map.orders,
    });
  }

  private sourceIdOf(device: TuyaDevice): string {
    const key = `name.${device.id}`;
    const stored = this.get(key);
    if (stored) return stored;
    const name = device.name.trim() || device.id;
    const owner = this.get(`owner.${name}`);
    const sourceId = owner && owner !== device.id ? `${name} ${device.id.slice(-4)}` : name;
    this.deps.settingsManager.set(`${PREFIX}${key}`, sourceId);
    this.deps.settingsManager.set(`${PREFIX}owner.${sourceId}`, device.id);
    return sourceId;
  }

  private publish(known: Known, data: Record<string, unknown>, sourceTimestamp?: number): void {
    if (Object.keys(data).length === 0) return;
    known.online = true;
    this.deps.deviceManager.updateDeviceData(
      INTEGRATION_ID,
      known.sourceId,
      data,
      ...(sourceTimestamp === undefined ? [] : [sourceTimestamp]),
    );
  }

  private setOnline(known: Known, online: boolean): void {
    known.online = online;
    this.deps.deviceManager.updateDeviceStatus(INTEGRATION_ID, known.sourceId, online ? "online" : "offline");
  }

  private setAllOffline(): void {
    for (const known of this.devices.values()) this.setOnline(known, false);
  }

  private setStatus(status: IntegrationStatus, detail: string | null): void {
    const was = this.status;
    this.status = status;
    this.detail = detail;
    if ((was === "connected") === (status === "connected")) return;
    this.deps.eventBus.emit({
      type: `system.integration.${status === "connected" ? "connected" : "disconnected"}`,
      integrationId: INTEGRATION_ID,
    });
  }

  private get(key: string): string | undefined {
    return this.deps.settingsManager.get(`${PREFIX}${key}`);
  }
}

export function createPlugin(
  deps: PluginDeps,
  fetchFn?: typeof fetch,
  connectFn?: MqttConnect,
): TuyaCloudPlugin {
  return new TuyaCloudPlugin(deps, fetchFn, connectFn);
}
