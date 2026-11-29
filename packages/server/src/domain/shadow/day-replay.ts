import type { Settings } from "@charge-on-solar/shared";
import type { ChargerReading } from "../charger-reading.ts";
import type { P1Reading } from "../p1-reading.ts";
import { noCar, type SimulatedCharger } from "./engine.ts";
import {
  ageAt,
  decideFromReadings,
  type LatestReadings,
  ShadowInputSeries,
} from "./readings.ts";
import type { RecordedShadowDecision } from "./recorded-decision.ts";

/** A 25-hour day at one P1 Reading a second; Zaptec is read far less often. */
export const readingsPerDayLimit = 25 * 3600;

/** A Reading older than this at a tick leaves the tick without a decision. */
export const freshReadingMs = 2 * 60_000;

/** A tick's Shadow decision, or why the Readings could not give one. */
export type TickOutcome = RecordedShadowDecision | string;

export interface ShadowDayBounds {
  /** The day's midnight: the first tick. */
  from: Date;
  /** The next midnight; no tick at or after it. */
  to: Date;
  settings: Settings;
}

/**
 * One day's Shadow decisions, calculated tick by tick as the Readings come
 * in, as if the Settings had held all day: from "No car" at midnight, with
 * nothing carried over from the day before. A tick decides from the Readings
 * received before it. See
 * docs/adr/0004-shadow-decisions-are-recalculated-not-stored.md.
 */
export class ShadowDay {
  readonly from: Date;
  readonly to: Date;
  readonly settings: Settings;
  readonly #series = new ShadowInputSeries();
  readonly #latest: LatestReadings = { p1: undefined, charger: undefined };
  readonly #decisions: RecordedShadowDecision[] = [];
  #simulated: SimulatedCharger = noCar;
  #nextTick: number;

  constructor({ from, to, settings }: ShadowDayBounds) {
    this.from = from;
    this.to = to;
    this.settings = settings;
    this.#nextTick = from.getTime();
  }

  /** The day's decisions so far, oldest first. */
  decisions(): readonly RecordedShadowDecision[] {
    return this.#decisions;
  }

  /** When the next tick is due; at or after `to` once the day is done. */
  nextTickAt(): Date {
    return new Date(this.#nextTick);
  }

  /** The newest Reading taken from each device. */
  latest(): Readonly<LatestReadings> {
    return this.#latest;
  }

  /**
   * Takes a P1 Reading, after the ticks due before it. Readings come oldest
   * first; one not newer than the last from the P1 meter is ignored.
   */
  receiveP1(reading: P1Reading): TickOutcome[] {
    return this.#receive("p1", reading);
  }

  /** As `receiveP1`, for a charger Reading. */
  receiveCharger(reading: ChargerReading): TickOutcome[] {
    return this.#receive("charger", reading);
  }

  /** Makes the decision of every tick up to and including `now`. */
  advanceTo(now: Date): TickOutcome[] {
    const outcomes: TickOutcome[] = [];
    const until = Math.min(now.getTime(), this.to.getTime() - 1);
    while (this.#nextTick <= until) {
      outcomes.push(this.#tick(new Date(this.#nextTick)));
      this.#nextTick += this.settings.tickIntervalSeconds * 1000;
    }
    return outcomes;
  }

  #receive<Device extends keyof LatestReadings>(
    device: Device,
    reading: NonNullable<LatestReadings[Device]>
  ): TickOutcome[] {
    const at = reading.receivedAt;
    const previous = this.#latest[device];
    if (previous && at.getTime() <= previous.receivedAt.getTime()) return [];
    const outcomes = this.advanceTo(at);
    if (at < this.from || at >= this.to) return outcomes;
    this.#latest[device] = reading;
    this.#series.sample(at, this.#latest, this.settings.mainFuseAmps);
    return outcomes;
  }

  #tick(at: Date): TickOutcome {
    const outcome = this.#decide(at);
    if (typeof outcome !== "string") {
      this.#simulated = outcome.simulated;
      this.#decisions.push(outcome);
    }
    this.#series.forgetBefore(at, this.settings);
    return outcome;
  }

  #decide(at: Date): TickOutcome {
    const { p1, charger } = this.#latest;
    if (!p1) return "no Reading from the P1 meter yet";
    if (!charger) return "no Reading from Zaptec yet";
    const quiet = quietDevice(at, p1, charger);
    if (quiet) {
      return `${quiet} has been quiet for more than ${freshReadingMs / 60_000} minutes`;
    }
    return decideFromReadings({
      now: at,
      charger,
      inputs: this.#series.averagedInputs(at, this.#latest, this.settings),
      simulated: this.#simulated,
      settings: this.settings,
    });
  }
}

export interface ShadowDayReplay extends ShadowDayBounds {
  /** No tick after it: the day is calculated up to now. */
  now: Date;
  /** The day's P1 Readings, oldest first. */
  p1Readings: P1Reading[];
  /** The day's charger Readings, oldest first. */
  chargerReadings: ChargerReading[];
}

/** The day's Shadow decisions, recalculated from its stored Readings. */
export function replayShadowDay({
  now,
  p1Readings,
  chargerReadings,
  ...bounds
}: ShadowDayReplay): RecordedShadowDecision[] {
  const day = new ShadowDay(bounds);
  receiveAll(day, p1Readings, chargerReadings);
  day.advanceTo(now);
  return [...day.decisions()];
}

/** Hands the day both devices' Readings in the order they were received. */
export function receiveAll(
  day: ShadowDay,
  p1Readings: P1Reading[],
  chargerReadings: ChargerReading[]
) {
  let p1Index = 0;
  let chargerIndex = 0;
  for (;;) {
    const p1 = p1Readings[p1Index];
    const charger = chargerReadings[chargerIndex];
    if (!p1 && !charger) return;
    if (p1 && (!charger || p1.receivedAt <= charger.receivedAt)) {
      day.receiveP1(p1);
      p1Index++;
    } else if (charger) {
      day.receiveCharger(charger);
      chargerIndex++;
    }
  }
}

/** The device whose newest Reading is too old at `at` to decide from. */
function quietDevice(
  at: Date,
  p1: P1Reading,
  charger: ChargerReading
): string | undefined {
  if ((ageAt(at, p1) ?? 0) > freshReadingMs) return "the P1 meter";
  if ((ageAt(at, charger) ?? 0) > freshReadingMs) return "Zaptec";
  return undefined;
}
