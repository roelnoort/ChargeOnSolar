import {
  type DayTimeline,
  dayTimelineBucketMs,
  dayTimelinePath,
  dayTimelineQuery,
} from "@charge-on-solar/shared";
import type { Hono } from "hono";
import type { Clock } from "../clock.ts";
import {
  amsterdamDayBounds,
  nextAmsterdamTime,
} from "../domain/amsterdam-time.ts";
import {
  toDayTimelineBuckets,
  toShadowSwitches,
} from "../domain/day-timeline.ts";
import { overrideStatusOf } from "../domain/override.ts";
import { replayShadowDay } from "../domain/shadow/day-replay.ts";
import { dailyFetchAt } from "../enphase/collector.ts";
import type { SettingsStore } from "../settings.ts";
import type { Storage } from "../storage/index.ts";
import { parseOr400 } from "./parse.ts";
import type { SessionEnv } from "./session.ts";

// A 25-hour day has 300 five-minute intervals; Enphase reports at most one each.
const solarIntervalsPerDayLimit = 300;
// Far more Manual overrides than a household sends by hand in a day.
const overridesPerDayLimit = 1000;
// A 25-hour day at one P1 Reading a second; Zaptec is read far less often.
const readingsPerDayLimit = 25 * 3600;

export interface DayTimelineDependencies {
  storage: Storage;
  clock: Clock;
  settings: SettingsStore;
  log: (line: string) => void;
}

export function addDayTimelineRoutes(
  app: Hono<SessionEnv>,
  { storage, clock, settings, log }: DayTimelineDependencies
) {
  app.get(dayTimelinePath, async (c) => {
    const { day } = parseOr400(dayTimelineQuery, c.req.query());
    const { start, end } = amsterdamDayBounds(day);
    const window = { from: start, to: end, bucketMs: dayTimelineBucketMs };
    const [
      solarFetchedAt,
      solarIntervals,
      netPower,
      chargerPower,
      p1Readings,
      chargerReadings,
      overrides,
    ] = await Promise.all([
      storage.solarFetchedAt(start),
      storage.listSolarIntervals({
        from: start,
        to: end,
        limit: solarIntervalsPerDayLimit,
      }),
      storage.averageNetPowerPerBucket(window),
      storage.averageChargerPowerPerBucket(window),
      storage.listP1Readings({
        from: start,
        to: end,
        limit: readingsPerDayLimit,
      }),
      storage.listChargerReadings({
        from: start,
        to: end,
        limit: readingsPerDayLimit,
      }),
      storage.listManualOverridesSent({
        from: start,
        to: end,
        limit: overridesPerDayLimit,
      }),
    ]);
    const replayStartedAt = clock.now();
    const shadowDecisions = replayShadowDay({
      from: start,
      to: end,
      now: replayStartedAt,
      p1Readings,
      chargerReadings,
      settings: settings.current(),
    });
    const replayMs = clock.now().getTime() - replayStartedAt.getTime();
    log(`Shadow decisions of ${day} recalculated in ${replayMs} ms`);
    const buckets = toDayTimelineBuckets({
      window,
      solarFetchedAt,
      solarCompleteAt: nextAmsterdamTime(
        start,
        dailyFetchAt.hour,
        dailyFetchAt.minute
      ),
      solarIntervals,
      netPower,
      chargerPower,
      shadowDecisions,
    });
    const body: DayTimeline = {
      day,
      start: start.toISOString(),
      end: end.toISOString(),
      solarFetchedAt: solarFetchedAt?.toISOString() ?? null,
      buckets: buckets.map((bucket) => ({
        ...bucket,
        start: bucket.start.toISOString(),
      })),
      shadowSwitches: toShadowSwitches(shadowDecisions).map((shadowSwitch) => ({
        ...shadowSwitch,
        at: shadowSwitch.at.toISOString(),
      })),
      overrides: overrides.map((override) => ({
        id: override.id,
        command: override.command,
        status: overrideStatusOf(override),
        sentAt: override.sentAt.toISOString(),
        userName: override.userName,
      })),
    };
    return c.json(body);
  });
}
