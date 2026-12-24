/** From Tuya's specifications and status codes to Sowel's data and orders. */

import { PlugReadings } from "./plug.js";
import type { DpRelation, Spec, Status } from "./tuya-client.js";

export interface DiscoveredData {
  key: string;
  type: "boolean" | "number" | "enum";
  category: string;
  unit?: string;
  enumValues?: string[];
}

export interface DiscoveredOrder extends DiscoveredData {
  min?: number;
  max?: number;
  step?: number;
  valueOn?: boolean;
  valueOff?: boolean;
}

interface Values {
  unit?: string;
  min?: number;
  max?: number;
  scale?: number;
  step?: number;
  range?: string[];
}

/** Thermostats, air conditioners, heaters, radiator valves (Home Assistant's climate categories). */
const CLIMATE = new Set(["wk", "wkf", "kt", "qn", "dbl", "rs", "mjj"]);
const SWITCH = /^switch(_\d+)?$/;
/** Tuya's words for the operating modes; the others (manual, program, eco…) are presets. */
const MODES: Record<string, string> = {
  auto: "auto",
  cold: "cool",
  cool: "cool",
  heat: "heat",
  hot: "heat",
  wet: "dry",
  wind: "fan",
  off: "off",
};
/** The plugs' energy counter. */
const ENERGY_CODE = "add_ele";
/** Sowel's energy page, zone totals and recipes find a measurement by these names. */
const METERING = new Set(["power", "current", "voltage", "energy"]);
const MEASURES: Record<string, { category: string; unit: string }> = {
  cur_power: { category: "power", unit: "W" },
  cur_current: { category: "current", unit: "A" },
  cur_voltage: { category: "voltage", unit: "V" },
  [ENERGY_CODE]: { category: "energy", unit: "Wh" },
  battery_percentage: { category: "battery", unit: "%" },
};
const CLIMATE_MEASURES: Record<string, { category: string; unit: string }> = {
  temp_current: { category: "temperature", unit: "°C" },
  temp_set: { category: "setpoint", unit: "°C" },
  humidity_current: { category: "humidity", unit: "%" },
};

const round = (n: number): number => Math.round(n * 1000) / 1000;
const isOnGrid = (value: number, step: number): boolean => Number.isInteger(round(value / step));

/**
 * The real step of a setpoint, when the device settles on another value than the one it was sent:
 * some declare 0.1 °C to Tuya and cut to 0.5. The finest step that explains it, null if none does.
 */
export function stepFrom(sent: number, settled: number): number | null {
  return (
    [0.5, 1].find(
      (step) => isOnGrid(settled, step) && !isOnGrid(sent, step) && Math.abs(settled - sent) < step,
    ) ?? null
  );
}

function parseValues(spec: Spec): Values {
  try {
    return (JSON.parse(spec.values) as Values | null) ?? {};
  } catch {
    return {};
  }
}

/** One status code: how it is declared, and how its values are translated both ways. */
class Point {
  readonly values: Values;
  readonly factor: number;
  readonly modes: Map<string, string> | null;
  readonly declaration: DiscoveredData;
  /** Learned from the device, in the declared unit; null: what it declares is right. */
  learnedStep: number | null = null;

  constructor(
    readonly spec: Spec,
    deviceCategory: string,
    increments: ReadonlySet<string>,
  ) {
    const { code } = spec;
    const climate = CLIMATE.has(deviceCategory);
    this.values = parseValues(spec);
    this.modes = climate && code === "mode" ? operationModes(this.values.range ?? []) : null;
    this.factor = 1 / 10 ** (this.values.scale ?? 0);

    if (spec.type === "Boolean") {
      const onOff = SWITCH.test(code);
      const category = !onOff ? "generic" : climate ? "power" : "light_state";
      this.declaration = { key: code, type: "boolean", category };
    } else if (spec.type === "Enum") {
      this.declaration = {
        key: code,
        type: "enum",
        category: this.modes ? "operation_mode" : "generic",
        enumValues: this.modes ? [...this.modes.values()] : (this.values.range ?? []),
      };
    } else {
      const unit = this.values.unit?.replace("℃", "°C").replace("℉", "°F");
      // Sowel adds up what is `energy`: a counter that holds a total stays generic.
      const measure = code === ENERGY_CODE && !increments.has(code) ? undefined : MEASURES[code];
      const known = measure ?? (climate ? CLIMATE_MEASURES[code] : undefined);
      // Tuya leaves the unit of this counter empty: it is kWh.
      if (known?.unit === "Wh" && unit?.toLowerCase() !== "wh") this.factor *= 1000;
      if (known?.unit === "A" && unit?.toLowerCase() === "ma") this.factor /= 1000;
      if (known?.unit === "W" && unit?.toLowerCase() === "kw") this.factor *= 1000;
      // Sowel's temperatures are in °C: a device set to °F keeps its readings, uncategorised.
      this.declaration =
        known && !(known.unit === "°C" && unit?.includes("F"))
          ? { key: METERING.has(known.category) ? known.category : code, type: "number", ...known }
          : { key: code, type: "number", category: "generic", ...(unit ? { unit } : {}) };
    }
  }

  order(): DiscoveredOrder {
    const { category: read, ...rest } = this.declaration;
    const category =
      { light_state: "toggle_power", power: "toggle_power", setpoint: "set_setpoint", operation_mode: "set_operation_mode" }[
        read
      ] ?? "generic";
    if (rest.type === "boolean") return { ...rest, category, valueOn: true, valueOff: false };
    if (rest.type === "enum") return { ...rest, category };
    const { min, max } = this.values;
    const step = this.learnedStep ?? round((this.values.step ?? 0) * this.factor);
    return {
      ...rest,
      category,
      ...(min !== undefined ? { min: round(min * this.factor) } : {}),
      ...(max !== undefined ? { max: round(max * this.factor) } : {}),
      ...(step ? { step } : {}),
    };
  }

  decode(value: unknown): unknown {
    switch (this.declaration.type) {
      case "boolean":
        return typeof value === "boolean" ? value : undefined;
      case "number":
        return typeof value === "number" ? round(value * this.factor) : undefined;
      default:
        if (typeof value !== "string") return undefined;
        return this.modes ? this.modes.get(value) : value;
    }
  }

  encode(value: unknown): unknown {
    const refuse = (): never => {
      throw new Error(`Invalid value for ${this.spec.code}: ${String(value)}`);
    };
    if (this.declaration.type === "boolean") {
      if (typeof value === "boolean") return value;
      const word = String(value).toUpperCase();
      return word === "ON" || word === "TRUE" ? true : word === "OFF" || word === "FALSE" ? false : refuse();
    }
    if (this.declaration.type === "number") {
      if ((typeof value !== "number" && typeof value !== "string") || value === "") return refuse();
      const step = this.learnedStep;
      const wanted = step ? Math.round(Number(value) / step) * step : Number(value);
      const raw = Math.round(wanted / this.factor);
      const { min = -Infinity, max = Infinity } = this.values;
      return raw >= min && raw <= max ? raw : refuse();
    }
    if (this.modes) return [...this.modes].find(([, mode]) => mode === value)?.[0] ?? refuse();
    return this.values.range?.includes(String(value)) ? String(value) : refuse();
  }
}

/** Null when the range holds presets: "auto" alone, next to "manual", is a programme. */
function operationModes(range: string[]): Map<string, string> | null {
  const modes = new Map(range.filter((v) => v in MODES).map((v) => [v, MODES[v]]));
  const presetsOnly = [...modes.values()].every((mode) => mode === "auto" || mode === "off");
  return presetsOnly || modes.size < range.length ? null : modes;
}

/** Strings, bitmaps and raw data points are left out. */
const READABLE = new Set(["Boolean", "Integer", "Enum"]);
/** Factory calibration of the metering plugs (voltage_coe, power_coe…). */
const CALIBRATION = /_coe$/;

export class DeviceMap {
  readonly data: DiscoveredData[];
  private readonly readings: Map<string, Point>;
  private readonly functions: Map<string, Point>;

  constructor(
    deviceCategory: string,
    specs: { functions: Spec[]; status: Spec[] },
    private readonly relations: DpRelation[] | null,
    increments: ReadonlySet<string> = new Set(),
  ) {
    const points = (list: Spec[]): Map<string, Point> =>
      new Map(
        list
          .filter((s) => READABLE.has(s.type) && !CALIBRATION.test(s.code))
          .map((s) => [s.code, new Point(s, deviceCategory, increments)]),
      );
    this.readings = points(specs.status);
    this.functions = points(specs.functions);
    this.data = [...this.readings.values()].map((p) => p.declaration);
  }

  get orders(): DiscoveredOrder[] {
    return [...this.functions.values()].map((p) => p.order());
  }

  isSetpoint(code: string): boolean {
    return this.functions.get(code)?.declaration.category === "setpoint";
  }

  learnStep(code: string, step: number | null): void {
    const point = this.functions.get(code);
    if (point) point.learnedStep = step;
  }

  /** The device holds a value finer than the step learned: it was wrong. */
  contradictsStep(code: string, value: unknown): boolean {
    const step = this.functions.get(code)?.learnedStep;
    return Boolean(step) && typeof value === "number" && !isOnGrid(value, step as number);
  }

  /** Tells the measurements of a plug from its state. */
  plugReadings(): PlugReadings {
    const switches = [...this.functions.keys()].filter((code) => SWITCH.test(code));
    const measures = this.data.filter((d) => METERING.has(d.category) && d.type === "number");
    return new PlugReadings(
      switches.length === 1 ? switches[0] : null,
      new Set(measures.map((d) => d.key)),
    );
  }

  /** The device's live messages are numbered data points, on their own topic. */
  get reportsByNumber(): boolean {
    return this.relations !== null;
  }

  decode(status: Status[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const { code, value } of status) {
      const point = this.readings.get(code);
      const decoded = point?.decode(value);
      if (point && decoded !== undefined) out[point.declaration.key] = decoded;
    }
    return out;
  }

  decodeLive(items: Record<string, unknown>[]): Record<string, unknown> {
    return this.decode(
      items.flatMap((item) => {
        if (typeof item.code === "string") return [{ code: item.code, value: item.value }];
        const relation = this.relations?.find((r) => r.dpId === Number(item.dpId));
        const code = relation && Object.keys(JSON.parse(relation.statusFormat) as object)[0];
        if (!code) return [];
        if (relation.valueConvert === "default") return [{ code, value: item.value }];
        // The other conversions are for lights and meters.
        if (relation.valueConvert !== "enum") return [];
        const raw = String(item.value);
        const mapped = relation.enumMappingMap?.[raw] ?? relation.enumMappingMap?.[raw.toLowerCase()];
        return [{ code, value: mapped?.value }];
      }),
    );
  }

  encode(key: string, value: unknown): Status {
    const point = this.functions.get(key);
    if (!point) throw new Error(`Unknown order ${key}`);
    return { code: key, value: point.encode(value) };
  }
}
