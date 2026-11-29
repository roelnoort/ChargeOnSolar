// The Shadow runner: keeps today's Shadow decisions in memory, calculated
// tick by tick from the live Readings, and hands the latest to the live
// state. Today is the same calculation the day timeline replays from stored
// Readings, so the Shadow decision card and the Shadow chart always agree;
// see docs/adr/0004-shadow-decisions-are-recalculated-not-stored.md. Shadow
// decisions are never sent to the charger: the runner has no Zaptec client
// to send them with.
import type { Cancel, Clock } from "../clock.ts";
import { amsterdamDate, amsterdamDayBounds } from "../domain/amsterdam-time.ts";
import type { LiveState } from "../domain/live-state.ts";
import {
  readingsPerDayLimit,
  receiveAll,
  ShadowDay,
  type TickOutcome,
} from "../domain/shadow/day-replay.ts";
import type { SettingsStore } from "../settings.ts";
import type { Storage } from "../storage/index.ts";
import { messageOf } from "../supervision.ts";

export interface ShadowRunnerOptions {
  clock: Clock;
  live: LiveState;
  storage: Storage;
  log: (line: string) => void;
  /** Today is calculated again from midnight whenever these are saved. */
  settings: SettingsStore;
}

export interface ShadowRunner {
  stop(): void;
}

/**
 * Calculates today from midnight from the stored Readings, shows its latest
 * Shadow decision, and from then on extends it at every tick.
 */
export async function startShadowRunner({
  clock,
  live,
  storage,
  log,
  settings,
}: ShadowRunnerOptions): Promise<ShadowRunner> {
  let day = newDay(clock.now());
  let lastSkipReason: string | undefined;
  let cancelNext: Cancel = () => {};
  let calculation = 0;

  function newDay(at: Date): ShadowDay {
    const { start, end } = amsterdamDayBounds(amsterdamDate(at));
    return new ShadowDay({
      from: start,
      to: end,
      settings: settings.current(),
    });
  }

  /** Today from midnight with the current Settings, from the stored Readings. */
  async function recalculate() {
    const started = ++calculation;
    const today = newDay(clock.now());
    const window = {
      from: today.from,
      to: today.to,
      limit: readingsPerDayLimit,
    };
    const [p1Readings, chargerReadings] = await Promise.all([
      storage.listP1Readings(window),
      storage.listChargerReadings(window),
    ]);
    if (started !== calculation) return;
    receiveAll(today, p1Readings, chargerReadings);
    day = today;
    receiveLive();
    day.advanceTo(clock.now());
    const latest = day.decisions().at(-1);
    if (latest) live.recordShadowDecision(latest);
    scheduleNextTick();
  }

  function rollOverTo(at: Date) {
    if (at >= day.to) day = newDay(at);
  }

  /** Hands today the live Readings it has not had yet. */
  function receiveLive() {
    const p1 = live.p1();
    const charger = live.charger();
    if (p1 && p1 !== day.latest().p1) {
      rollOverTo(p1.receivedAt);
      show(day.receiveP1(p1));
    }
    if (charger && charger !== day.latest().charger) {
      rollOverTo(charger.receivedAt);
      show(day.receiveCharger(charger));
    }
  }

  function tick() {
    const now = clock.now();
    show(day.advanceTo(now));
    rollOverTo(now);
    show(day.advanceTo(now));
    scheduleNextTick();
  }

  function scheduleNextTick() {
    cancelNext();
    const next = Math.min(day.nextTickAt().getTime(), day.to.getTime());
    cancelNext = clock.after(Math.max(0, next - clock.now().getTime()), tick);
  }

  function show(outcomes: TickOutcome[]) {
    for (const outcome of outcomes) {
      if (typeof outcome === "string") {
        if (outcome !== lastSkipReason) log(`No Shadow decision: ${outcome}`);
        lastSkipReason = outcome;
      } else {
        lastSkipReason = undefined;
        live.recordShadowDecision(outcome);
      }
    }
  }

  const recalculateLogged = () =>
    recalculate().catch((error: unknown) =>
      log(`Shadow decisions not recalculated: ${messageOf(error)}`)
    );

  await recalculate();
  const stopListening = live.onChange(receiveLive);
  const stopSettings = settings.onChange(recalculateLogged);

  return {
    stop() {
      calculation++;
      cancelNext();
      stopListening();
      stopSettings();
    },
  };
}
