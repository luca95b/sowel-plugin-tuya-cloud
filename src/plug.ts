/** What a metering plug really measured, told apart from what Tuya's cloud keeps repeating. */

/** The longest window one energy increment is spread back over: the plugs report every 30 minutes. */
const ENERGY_WINDOW_MS = 30 * 60_000;

type Data = Record<string, unknown>;

export class PlugReadings {
  private readonly last = new Map<string, unknown>();
  private on: boolean | null = null;
  private energyAt = 0;

  /** `switchKey`: the plug's only switch, null when none or several (which one draws is unknown). */
  constructor(
    private readonly switchKey: string | null,
    private readonly measures: ReadonlySet<string>,
  ) {}

  live(data: Data): Data {
    for (const key of this.measures) if (key in data) this.last.set(key, data[key]);
    return this.settle(data);
  }

  /**
   * A full read of the cloud repeats the last measurements whatever their age: published again,
   * Sowel would take them for new ones. Only one missed by the live messages is let through.
   * A zero while the plug is on is most likely the one it had when it was off: unknown.
   */
  reread(data: Data): Data {
    const out = this.live(
      Object.fromEntries(
        Object.entries(data).filter(([k, v]) => !this.measures.has(k) || this.last.get(k) !== v),
      ),
    );
    if (!this.on) return out;
    return Object.fromEntries(
      Object.entries(out).map(([k, v]) => [k, v === 0 && (k === "power" || k === "current") ? null : v]),
    );
  }

  /**
   * Start of the window an increment covers, in epoch seconds: Sowel's contract for energy that is
   * already a total. Null for a message delivered twice.
   */
  energyWindow(at: number): number | null {
    if (at <= this.energyAt) return null;
    const start = Math.max(this.energyAt, at - ENERGY_WINDOW_MS);
    this.energyAt = at;
    return Math.floor(start / 1000);
  }

  /** Off, it draws nothing; back on, what it draws is unknown until it measures again. */
  private settle(data: Data): Data {
    if (this.switchKey === null) return data;
    const was = this.on;
    const now = data[this.switchKey];
    if (typeof now === "boolean") this.on = now;
    const drawn = ["power", "current"].filter((key) => this.measures.has(key));
    if (this.on === false && Object.keys(data).length > 0) {
      return { ...data, ...Object.fromEntries(drawn.map((key) => [key, 0])) };
    }
    if (was === false && this.on) return { ...Object.fromEntries(drawn.map((key) => [key, null])), ...data };
    return data;
  }
}
