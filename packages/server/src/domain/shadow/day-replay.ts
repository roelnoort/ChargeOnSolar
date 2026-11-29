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

/** A Reading older than this at a tick leaves the tick without a decision. */
export const freshReadingMs = 2 * 60_000;

export interface ShadowDayReplay {
  /** The day's midnight: the first tick. */
  from: Date;
  /** The next midnight; no tick at or after it. */
  to: Date;
  /** No tick after it: the day is calculated up to now. */
  now: Date;
  /** The day's P1 Readings, oldest first. */
  p1Readings: P1Reading[];
  /** The day's charger Readings, oldest first. */
  chargerReadings: ChargerReading[];
  settings: Settings;
}

/**
 * The day's Shadow decisions, recalculated from its Readings as if the
 * Settings had held all day: from "No car" at midnight, with nothing carried
 * over from the day before; see
 * docs/adr/0004-shadow-decisions-are-recalculated-not-stored.md.
 */
export function replayShadowDay({
  from,
  to,
  now,
  p1Readings,
  chargerReadings,
  settings,
}: ShadowDayReplay): RecordedShadowDecision[] {
  const tickMs = settings.tickIntervalSeconds * 1000;
  const lastTick = Math.min(to.getTime() - 1, now.getTime());
  const series = new ShadowInputSeries();
  const latest: LatestReadings = { p1: undefined, charger: undefined };
  let p1Index = 0;
  let chargerIndex = 0;
  let simulated: SimulatedCharger = noCar;
  const decisions: RecordedShadowDecision[] = [];

  /** Samples every Reading received up to and including `until`, in order. */
  function receiveUntil(until: number) {
    for (;;) {
      const p1 = p1Readings[p1Index];
      const charger = chargerReadings[chargerIndex];
      const p1At = p1?.receivedAt.getTime() ?? Number.POSITIVE_INFINITY;
      const chargerAt =
        charger?.receivedAt.getTime() ?? Number.POSITIVE_INFINITY;
      const at = Math.min(p1At, chargerAt);
      if (at > until) return;
      if (p1 && p1At === at) {
        latest.p1 = p1;
        p1Index++;
      } else {
        latest.charger = charger;
        chargerIndex++;
      }
      series.sample(new Date(at), latest, settings.mainFuseAmps);
    }
  }

  for (let tick = from.getTime(); tick <= lastTick; tick += tickMs) {
    const at = new Date(tick);
    receiveUntil(tick);
    if (isFresh(at, latest)) {
      const recorded = decideFromReadings({
        now: at,
        charger: latest.charger,
        inputs: series.averagedInputs(at, latest, settings),
        simulated,
        settings,
      });
      if (typeof recorded !== "string") {
        simulated = recorded.simulated;
        decisions.push(recorded);
      }
    }
    series.forgetBefore(at, settings);
  }
  return decisions;
}

function isFresh(at: Date, { p1, charger }: LatestReadings): boolean {
  return [ageAt(at, p1), ageAt(at, charger)].every(
    (age) => age !== null && age <= freshReadingMs
  );
}
