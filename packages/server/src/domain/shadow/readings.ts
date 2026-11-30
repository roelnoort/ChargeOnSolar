// Turns Readings into what the Shadow engine decides from: the Shadow runner
// feeds it live Readings, the day's recalculation feeds it stored ones.
import type {
  AveragedInputs,
  ChargerState,
  Settings,
} from "@charge-on-solar/shared";
import { type ChargerReading, toChargerState } from "../charger-reading.ts";
import { fuseHeadroomA, surplusW } from "../energy.ts";
import type { P1Reading } from "../p1-reading.ts";
import {
  type CarState,
  decideShadow,
  type ShadowSnapshot,
  type SimulatedCharger,
  stampShadowSettings,
} from "./engine.ts";
import type { RecordedShadowDecision } from "./recorded-decision.ts";
import { StepSeries } from "./step-series.ts";

const second = 1000;
const minute = 60_000;

/** The newest Reading from each device at one moment. */
export interface LatestReadings {
  p1: P1Reading | undefined;
  charger: ChargerReading | undefined;
}

/** The values the engine averages, as the Readings arrive. */
export class ShadowInputSeries {
  #surplusW = new StepSeries();
  #netPowerW = new StepSeries();
  #chargerPowerW = new StepSeries();
  #fuseHeadroomA = new StepSeries();

  /** Takes the values from `at` on, from the newest Readings then. */
  sample(at: Date, { p1, charger }: LatestReadings, mainFuseAmps: number) {
    this.#surplusW.add(at, surplusW(p1, charger));
    this.#netPowerW.add(at, p1?.netPowerW ?? null);
    this.#chargerPowerW.add(at, charger?.chargerPowerW ?? null);
    this.#fuseHeadroomA.add(at, fuseHeadroomA(p1, charger, mainFuseAmps));
  }

  averagedInputs(
    now: Date,
    { p1, charger }: LatestReadings,
    settings: Settings
  ): AveragedInputs {
    const ago = (milliseconds: number) =>
      new Date(now.getTime() - milliseconds);
    const overTick = (values: StepSeries) =>
      values.average(ago(settings.tickIntervalSeconds * second), now);
    return {
      surplusW: overTick(this.#surplusW),
      netPowerW: overTick(this.#netPowerW),
      // No solar system is read yet.
      solarProductionW: null,
      chargerPowerW: overTick(this.#chargerPowerW),
      fuseHeadroomA: overTick(this.#fuseHeadroomA),
      startWindowSurplusW: this.#surplusW.average(
        ago(settings.startWindowMinutes * minute),
        now
      ),
      stopWindowSurplusW: this.#surplusW.average(
        ago(settings.stopWindowMinutes * minute),
        now
      ),
      dataAgeMs: {
        p1: ageAt(now, p1),
        charger: ageAt(now, charger),
        solar: null,
      },
    };
  }

  /** Drops what no average from `now` on can need. */
  forgetBefore(now: Date, settings: Settings) {
    const longestKeptMs =
      Math.max(settings.startWindowMinutes, settings.stopWindowMinutes) *
        minute +
      settings.tickIntervalSeconds * second;
    const cutoff = new Date(now.getTime() - longestKeptMs);
    this.#surplusW.forgetBefore(cutoff);
    this.#netPowerW.forgetBefore(cutoff);
    this.#chargerPowerW.forgetBefore(cutoff);
    this.#fuseHeadroomA.forgetBefore(cutoff);
  }
}

/** How old a Reading is at `now`, in milliseconds; null without one. */
export function ageAt(
  now: Date,
  reading: { receivedAt: Date } | undefined
): number | null {
  return reading ? now.getTime() - reading.receivedAt.getTime() : null;
}

/**
 * The Shadow decision at `now`, with the simulated charger after it, or why
 * the Readings cannot give one.
 */
export function decideFromReadings({
  now,
  series,
  latest,
  simulated,
  settings,
}: {
  now: Date;
  series: ShadowInputSeries;
  latest: LatestReadings;
  simulated: SimulatedCharger;
  settings: Settings;
}): RecordedShadowDecision | string {
  const { charger } = latest;
  const inputs = series.averagedInputs(now, latest, settings);
  if (!charger) return "no Reading from Zaptec yet";
  const snapshot = toSnapshot(now, charger, inputs);
  if (typeof snapshot === "string") return snapshot;
  const { decision, next } = decideShadow(snapshot, simulated, settings);
  return {
    at: now,
    decision,
    simulated: next,
    phaseSetting: snapshot.phases,
    inputs,
    zaptec: {
      availableCurrentMode: charger.availableCurrentMode,
      enabledFeatures: charger.enabledFeatures,
      surplusModeActive: charger.surplusModeActive,
      chargeCurrentSetA: charger.chargingCurrentSetA,
    },
    stamp: stampShadowSettings(settings),
  };
}

/** What the engine needs, or why the Readings cannot give it. */
function toSnapshot(
  at: Date,
  charger: ChargerReading,
  inputs: AveragedInputs
): ShadowSnapshot | string {
  const car = carStateOf(charger);
  if (!car) return "Zaptec's charger state is unknown";
  if (charger.phaseSetting === null) return "the Phase setting is unknown";
  if (charger.maxCurrentA === null)
    return "the charger's maximum current is unknown";
  if (inputs.fuseHeadroomA === null) return "the Fuse headroom is unknown";
  if (inputs.startWindowSurplusW === null || inputs.stopWindowSurplusW === null)
    return "the Surplus is unknown";
  return {
    at,
    ...car,
    phases: charger.phaseSetting,
    chargerMaximumAmps: charger.maxCurrentA,
    startWindowSurplusWatts: inputs.startWindowSurplusW,
    stopWindowSurplusWatts: inputs.stopWindowSurplusW,
    fuseHeadroomAmps: inputs.fuseHeadroomA,
  };
}

const carStates: Record<
  ChargerState,
  { car: CarState; finalStopPause: boolean } | undefined
> = {
  disconnected: { car: "none", finalStopPause: false },
  connected: { car: "accepting", finalStopPause: false },
  charging: { car: "accepting", finalStopPause: false },
  paused: { car: "accepting", finalStopPause: true },
  finished: { car: "not-accepting", finalStopPause: false },
  unknown: undefined,
};

function carStateOf(charger: ChargerReading) {
  return carStates[toChargerState(charger)];
}
