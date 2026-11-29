// The Shadow runner: every tick it averages the live data, asks the Shadow
// engine what Automatic control would do, records the decision and hands it
// to the live state. Shadow decisions are never sent to the charger: the
// runner has no Zaptec client to send them with.
import type { Settings } from "@charge-on-solar/shared";
import type { Cancel, Clock } from "../clock.ts";
import type { LiveState } from "../domain/live-state.ts";
import { noCar, type SimulatedCharger } from "../domain/shadow/engine.ts";
import {
  decideFromReadings,
  type LatestReadings,
  ShadowInputSeries,
} from "../domain/shadow/readings.ts";
import type { Storage } from "../storage/index.ts";
import { messageOf } from "../supervision.ts";

export interface ShadowRunnerOptions {
  clock: Clock;
  live: LiveState;
  storage: Storage;
  log: (line: string) => void;
  /** Read afresh at every tick, so a change takes effect at the next one. */
  settings: () => Settings;
}

export interface ShadowRunner {
  stop(): void;
}

const second = 1000;

/**
 * Starts ticking. The simulated charger and the live state carry on from the
 * last recorded Shadow decision, so a restart does not forget a simulated
 * charge session or leave the Now tab empty until the first tick;
 * see docs/adr/0002-simulated-charger-from-the-last-shadow-decision.md.
 */
export async function startShadowRunner({
  clock,
  live,
  storage,
  log,
  settings,
}: ShadowRunnerOptions): Promise<ShadowRunner> {
  const lastRecorded = await storage.latestShadowDecision();
  if (lastRecorded) live.recordShadowDecision(lastRecorded);
  let simulated: SimulatedCharger = lastRecorded?.simulated ?? noCar;
  const series = new ShadowInputSeries();
  let lastSkipReason: string | undefined;
  const latest = (): LatestReadings => ({
    p1: live.p1(),
    charger: live.charger(),
  });

  function sample() {
    series.sample(clock.now(), latest(), settings().mainFuseAmps);
  }

  async function decide(now: Date, current: Settings) {
    const readings = latest();
    const recorded = decideFromReadings({
      now,
      charger: readings.charger,
      inputs: series.averagedInputs(now, readings, current),
      simulated,
      settings: current,
    });
    if (typeof recorded === "string") return skip(recorded);
    lastSkipReason = undefined;
    simulated = recorded.simulated;
    await storage.recordShadowDecision(recorded);
    live.recordShadowDecision(recorded);
  }

  function skip(reason: string) {
    if (reason !== lastSkipReason) log(`No Shadow decision: ${reason}`);
    lastSkipReason = reason;
  }

  const scheduleTick = () =>
    clock.after(settings().tickIntervalSeconds * second, tick);
  let cancelNext: Cancel = scheduleTick();
  function tick() {
    cancelNext = scheduleTick();
    const now = clock.now();
    const current = settings();
    decide(now, current).catch((error: unknown) =>
      log(`Shadow decision not recorded: ${messageOf(error)}`)
    );
    series.forgetBefore(now, current);
  }

  sample();
  const stopListening = live.onChange(sample);

  return {
    stop() {
      cancelNext();
      stopListening();
    },
  };
}
