import {
  csrfHeader,
  type DayTimeline,
  dayTimeline,
  dayTimelinePath,
  manualOverride,
  type OverrideCommand,
  overridesPath,
  type Settings,
  settings,
  settingsPath,
  solarRefreshPath,
} from "@charge-on-solar/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  startTestServer,
  type TestServer,
  type TestServerOptions,
} from "../testing/harness.ts";

let server: TestServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const second = 1000;
const minute = 60_000;

async function start(options: TestServerOptions) {
  server = await startTestServer(options);
  return server;
}

async function timeline(testServer: TestServer, day: string) {
  const response = await testServer.requestSignedIn(
    `${dayTimelinePath}?day=${day}`
  );
  expect(response.status).toBe(200);
  return dayTimeline.parse(await response.json());
}

function bucketAt(day: DayTimeline, start: string) {
  return day.buckets.find((bucket) => bucket.start === start);
}

async function sendOverride(testServer: TestServer, command: OverrideCommand) {
  const response = await testServer.requestSignedIn(overridesPath, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [csrfHeader.name]: csrfHeader.value,
    },
    body: JSON.stringify({ command }),
  });
  expect(response.status).toBe(200);
  return manualOverride.parse(await response.json());
}

async function refreshSolar(testServer: TestServer) {
  const response = await testServer.requestSignedIn(solarRefreshPath, {
    method: "POST",
    headers: { [csrfHeader.name]: csrfHeader.value },
  });
  expect(response.status).toBe(200);
}

describe("GET /api/day-timeline", () => {
  it("averages the day's recorded Readings and Solar production into 5-minute buckets", async () => {
    // 2026-06-01 is a summer day: Europe/Amsterdam is UTC+2.
    const testServer = await start({
      now: new Date("2026-06-01T08:00:00.000Z"),
      charger: { chargerPowerW: 3000 },
      solar: [
        { endAt: "2026-06-01T08:05:00.000Z", solarProductionW: 1200 },
        { endAt: "2026-06-01T08:10:00.000Z", solarProductionW: 1500 },
      ],
    });
    const { p1, clock } = testServer;
    p1.send({ netPowerW: 1000 });
    clock.advance(2 * minute);
    p1.send({ netPowerW: -500 });
    clock.advance(4 * minute);
    p1.send({ netPowerW: 2000 });
    await testServer.pollZaptec(minute);
    clock.advance(5 * minute);
    await refreshSolar(testServer);
    await testServer.settle();

    const day = await timeline(testServer, "2026-06-01");

    expect(day.day).toBe("2026-06-01");
    expect(day.start).toBe("2026-05-31T22:00:00.000Z");
    expect(day.end).toBe("2026-06-01T22:00:00.000Z");
    expect(day.solarFetchedAt).toBe("2026-06-01T08:12:00.000Z");
    expect(day.buckets).toHaveLength(288);
    expect(day.buckets[0]?.start).toBe("2026-05-31T22:00:00.000Z");
    expect(bucketAt(day, "2026-06-01T07:55:00.000Z")).toEqual({
      start: "2026-06-01T07:55:00.000Z",
      solarProductionW: 0,
      netPowerW: null,
      chargerPowerW: null,
      shadowChargerPowerW: null,
    });
    expect(bucketAt(day, "2026-06-01T08:00:00.000Z")).toEqual({
      start: "2026-06-01T08:00:00.000Z",
      solarProductionW: 1200,
      netPowerW: 250,
      chargerPowerW: 3000,
      shadowChargerPowerW: null,
    });
    expect(bucketAt(day, "2026-06-01T08:05:00.000Z")).toEqual({
      start: "2026-06-01T08:05:00.000Z",
      solarProductionW: 1500,
      netPowerW: 2000,
      chargerPowerW: 3000,
      shadowChargerPowerW: null,
    });
    expect(bucketAt(day, "2026-06-01T08:10:00.000Z")).toMatchObject({
      solarProductionW: null,
      netPowerW: null,
    });
  });

  it("leaves Solar production out of a day Enphase has not been asked for yet", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T08:00:00.000Z"),
      charger: { chargerPowerW: 2000 },
      solar: [{ endAt: "2026-06-01T08:00:00.000Z", solarProductionW: 900 }],
    });
    testServer.p1.send({ netPowerW: 400 });

    const day = await timeline(testServer, "2026-06-01");

    expect(day.solarFetchedAt).toBeNull();
    expect(day.buckets.every((b) => b.solarProductionW === null)).toBe(true);
    expect(bucketAt(day, "2026-06-01T08:00:00.000Z")).toEqual({
      start: "2026-06-01T08:00:00.000Z",
      solarProductionW: null,
      netPowerW: 400,
      chargerPowerW: 2000,
      shadowChargerPowerW: null,
    });
  });

  it("does not count a fetch of one day towards another", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T08:00:00.000Z"),
      solar: [
        { endAt: "2026-05-31T10:00:00.000Z", solarProductionW: 800 },
        { endAt: "2026-06-01T08:00:00.000Z", solarProductionW: 900 },
      ],
    });
    await refreshSolar(testServer);

    const yesterday = await timeline(testServer, "2026-05-31");

    expect(yesterday.solarFetchedAt).toBeNull();
    expect(yesterday.buckets.every((b) => b.solarProductionW === null)).toBe(
      true
    );
  });

  it("covers the whole of a day once the daily fetch has run", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T08:00:00.000Z"),
      solar: [{ endAt: "2026-06-01T12:00:00.000Z", solarProductionW: 2500 }],
    });
    // The daily fetch runs at 23:30 Amsterdam time: 21:30 UTC.
    await testServer.advanceUntilSolarFetch(13.5 * 60 * minute);
    testServer.clock.advance(3 * 60 * minute);

    const day = await timeline(testServer, "2026-06-01");

    expect(day.solarFetchedAt).toBe("2026-06-01T21:30:00.000Z");
    expect(bucketAt(day, "2026-06-01T11:55:00.000Z")?.solarProductionW).toBe(
      2500
    );
    expect(bucketAt(day, "2026-06-01T21:25:00.000Z")?.solarProductionW).toBe(0);
    // The sun has set by 23:30 (ADR 0002): the rest of the day had none.
    expect(bucketAt(day, "2026-06-01T21:30:00.000Z")?.solarProductionW).toBe(0);
    expect(day.buckets.at(-1)?.solarProductionW).toBe(0);
  });

  it("leaves the rest of today unknown after a refresh", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T08:02:00.000Z"),
    });
    await refreshSolar(testServer);

    const day = await timeline(testServer, "2026-06-01");

    expect(bucketAt(day, "2026-06-01T07:55:00.000Z")?.solarProductionW).toBe(0);
    expect(bucketAt(day, "2026-06-01T08:00:00.000Z")?.solarProductionW).toBe(
      null
    );
    expect(day.buckets.at(-1)?.solarProductionW).toBeNull();
  });

  describe("on the days summer time starts and ends", () => {
    it("has 23 hours on the day the clocks go forward", async () => {
      const testServer = await start({
        now: new Date("2026-03-29T12:00:00.000Z"),
      });

      const day = await timeline(testServer, "2026-03-29");

      expect(day.start).toBe("2026-03-28T23:00:00.000Z");
      expect(day.end).toBe("2026-03-29T22:00:00.000Z");
      expect(day.buckets).toHaveLength(276);
      expect(day.buckets.at(-1)?.start).toBe("2026-03-29T21:55:00.000Z");
    });

    it("has 25 hours on the day the clocks go back, up to its own midnight", async () => {
      // 23:58 in Amsterdam, on winter time: UTC+1.
      const testServer = await start({
        now: new Date("2026-10-25T22:58:00.000Z"),
      });
      testServer.p1.send({ netPowerW: 700 });
      testServer.clock.advance(3 * minute);
      testServer.p1.send({ netPowerW: -300 });

      const day = await timeline(testServer, "2026-10-25");
      const nextDay = await timeline(testServer, "2026-10-26");

      expect(day.start).toBe("2026-10-24T22:00:00.000Z");
      expect(day.end).toBe("2026-10-25T23:00:00.000Z");
      expect(day.buckets).toHaveLength(300);
      expect(day.buckets.at(-1)).toMatchObject({
        start: "2026-10-25T22:55:00.000Z",
        netPowerW: 700,
      });
      expect(nextDay.start).toBe("2026-10-25T23:00:00.000Z");
      expect(nextDay.buckets).toHaveLength(288);
      expect(nextDay.buckets[0]).toMatchObject({
        start: "2026-10-25T23:00:00.000Z",
        netPowerW: -300,
      });
    });
  });

  it("refuses a day that is not a calendar date", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T08:00:00.000Z"),
    });

    const response = await testServer.requestSignedIn(
      `${dayTimelinePath}?day=2026-02-30`
    );

    expect(response.status).toBe(400);
  });
});

describe("GET /api/day-timeline: the Shadow and the Manual overrides", () => {
  /** A Go 2 on 1 phase, up to 16 A, with a car plugged in and asking for charge. */
  const carPluggedIn = {
    operationMode: 2,
    chargerPowerW: 0,
    phaseSetting: 1,
    maxCurrentA: 16,
    phaseCurrentsA: { l1: 0, l2: 0, l3: 0 },
    availableCurrentMode: 2,
  } as const;

  function exporting(watts: number) {
    return {
      netPowerW: -watts,
      phases: { l1: { powerW: -watts, currentA: watts / 230, voltageV: 230 } },
    };
  }

  function importing(watts: number) {
    return {
      netPowerW: watts,
      phases: { l1: { powerW: watts, currentA: watts / 230, voltageV: 230 } },
    };
  }

  type P1Send = Parameters<TestServer["p1"]["send"]>[0];

  /** The P1 meter reporting the same Reading for a while, every 10 seconds. */
  async function report(
    testServer: TestServer,
    reading: P1Send,
    milliseconds: number
  ) {
    for (let left = milliseconds; left > 0; left -= 10 * second) {
      testServer.p1.send(reading);
      await testServer.advance(Math.min(left, 10 * second));
    }
  }

  async function changeSettings(
    testServer: TestServer,
    changes: Partial<Settings>
  ) {
    const current = settings.parse(
      await (await testServer.requestSignedIn(settingsPath)).json()
    );
    const response = await testServer.requestSignedIn(settingsPath, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        [csrfHeader.name]: csrfHeader.value,
      },
      body: JSON.stringify({ ...current, ...changes }),
    });
    expect(response.status).toBe(200);
  }

  function realChart(day: DayTimeline) {
    return day.buckets.map(({ shadowChargerPowerW: _shadow, ...real }) => real);
  }

  /** Starts at 12:01 on 14 A, drops to 10 A at 12:16 and stops at 12:20. */
  async function sunnyThenCloudy() {
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: carPluggedIn,
    });
    await report(testServer, exporting(3300), minute);
    await report(testServer, exporting(2300), 15 * minute);
    await report(testServer, importing(500), 9 * minute);
    return testServer;
  }

  /**
   * No Surplus until 12:06, 2400 W of Surplus until 12:46, then 500 W;
   * unplugged at 12:53.
   */
  async function sunnyHour() {
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: carPluggedIn,
    });
    await report(testServer, exporting(0), 6 * minute);
    await report(testServer, exporting(2400), 40 * minute);
    await report(testServer, exporting(500), 7 * minute);
    testServer.zaptec.set({ ...carPluggedIn, operationMode: 1 });
    await report(testServer, exporting(500), minute);
    return testServer;
  }

  it("models Charger power per bucket from the Shadow Charging current and Phase setting", async () => {
    const testServer = await sunnyThenCloudy();

    const day = await timeline(testServer, "2026-06-01");

    expect(bucketAt(day, "2026-06-01T11:55:00.000Z")?.shadowChargerPowerW).toBe(
      null
    );
    // 12:01 to 12:04, each on 14 A × 230 V × 1 phase.
    expect(bucketAt(day, "2026-06-01T12:00:00.000Z")?.shadowChargerPowerW).toBe(
      3220
    );
    // 12:15 on 14 A, then four minutes on 10 A.
    expect(
      bucketAt(day, "2026-06-01T12:15:00.000Z")?.shadowChargerPowerW
    ).toBeCloseTo(((14 + 4 * 10) / 5) * 230);
    expect(bucketAt(day, "2026-06-01T12:20:00.000Z")?.shadowChargerPowerW).toBe(
      0
    );
    expect(bucketAt(day, "2026-06-01T12:30:00.000Z")?.shadowChargerPowerW).toBe(
      null
    );
  });

  it("lists the Shadow starts and stops, with the Charging current started or stopped at", async () => {
    const testServer = await sunnyThenCloudy();

    const day = await timeline(testServer, "2026-06-01");

    expect(day.shadowSwitches).toEqual([
      { at: "2026-06-01T12:01:00.000Z", kind: "start", currentA: 14 },
      { at: "2026-06-01T12:20:00.000Z", kind: "stop", currentA: 10 },
    ]);
  });

  it("follows one charge session through a sunny hour with the default Settings", async () => {
    const testServer = await sunnyHour();

    const day = await timeline(testServer, "2026-06-01");

    expect(day.shadowSwitches).toEqual([
      // The 10-minute average still holds the Surplus-less minutes before 12:06.
      { at: "2026-06-01T12:09:00.000Z", kind: "start", currentA: 6 },
      { at: "2026-06-01T12:52:00.000Z", kind: "stop", currentA: 8 },
    ]);
    const shadowAt = (start: string) =>
      bucketAt(day, start)?.shadowChargerPowerW;
    // 12:01 is the first tick with a minute of Readings behind it.
    expect(shadowAt("2026-06-01T12:00:00.000Z")).toBe(0);
    // 12:05 to 12:08 not charging, then 12:09 on 6 A.
    expect(shadowAt("2026-06-01T12:05:00.000Z")).toBe((6 * 230) / 5);
    expect(shadowAt("2026-06-01T12:25:00.000Z")).toBe(10 * 230);
    // 12:50 and 12:51 on 8 A, then stopped, then No car.
    expect(shadowAt("2026-06-01T12:50:00.000Z")).toBe((2 * 8 * 230) / 5);
  });

  it("recalculates a past day's Shadow chart with the Solar mode as it is now", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: carPluggedIn,
    });
    // Less than 6 A worth of Surplus: only All solar starts on it.
    await report(testServer, exporting(800), 10 * minute);
    testServer.clock.advance(24 * 60 * minute);
    await testServer.settle();

    const solarOnly = await timeline(testServer, "2026-06-01");
    await changeSettings(testServer, { solarMode: "all-solar" });
    const allSolar = await timeline(testServer, "2026-06-01");

    expect(solarOnly.shadowSwitches).toEqual([]);
    expect(bucketAt(solarOnly, "2026-06-01T12:05:00.000Z")).toMatchObject({
      shadowChargerPowerW: 0,
    });
    expect(allSolar.shadowSwitches).toEqual([
      { at: "2026-06-01T12:01:00.000Z", kind: "start", currentA: 6 },
    ]);
    expect(bucketAt(allSolar, "2026-06-01T12:05:00.000Z")).toMatchObject({
      shadowChargerPowerW: 6 * 230,
    });
    expect(realChart(allSolar)).toEqual(realChart(solarOnly));
  });

  it("recalculates a past day's Shadow chart with the other Settings as they are now", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: carPluggedIn,
    });
    await report(testServer, exporting(0), 5 * minute);
    await report(testServer, exporting(3300), 10 * minute);
    testServer.clock.advance(24 * 60 * minute);
    await testServer.settle();

    const fiveMinuteWindow = await timeline(testServer, "2026-06-01");
    await changeSettings(testServer, { startWindowMinutes: 1 });
    const oneMinuteWindow = await timeline(testServer, "2026-06-01");

    // From 12:08 the last 5 minutes average 6 A worth of Surplus or more.
    expect(fiveMinuteWindow.shadowSwitches[0]).toEqual({
      at: "2026-06-01T12:08:00.000Z",
      kind: "start",
      currentA: 8,
    });
    expect(oneMinuteWindow.shadowSwitches[0]).toEqual({
      at: "2026-06-01T12:06:00.000Z",
      kind: "start",
      currentA: 14,
    });
    expect(realChart(oneMinuteWindow)).toEqual(realChart(fiveMinuteWindow));
  });

  it("starts each day from No car, whatever the day before ended on", async () => {
    // 23:50 in Amsterdam on summer time: UTC+2.
    const testServer = await start({
      now: new Date("2026-05-31T21:50:00.000Z"),
      charger: carPluggedIn,
    });
    await report(testServer, exporting(3300), 20 * minute);

    const dayBefore = await timeline(testServer, "2026-05-31");
    const day = await timeline(testServer, "2026-06-01");

    expect(dayBefore.shadowSwitches).toEqual([
      { at: "2026-05-31T21:51:00.000Z", kind: "start", currentA: 14 },
    ]);
    expect(day.shadowSwitches).toEqual([
      { at: "2026-05-31T22:01:00.000Z", kind: "start", currentA: 14 },
    ]);
  });

  it("makes no Shadow decisions while the P1 meter is quiet", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: carPluggedIn,
    });
    await report(testServer, exporting(3300), 10 * minute);
    await testServer.advance(10 * minute);
    await report(testServer, exporting(3300), 10 * minute);

    const day = await timeline(testServer, "2026-06-01");
    const shadowAt = (start: string) =>
      bucketAt(day, start)?.shadowChargerPowerW;

    // The last Reading came at 12:09:50, so 12:11 is the last tick it counts for.
    expect(shadowAt("2026-06-01T12:10:00.000Z")).toBe(14 * 230);
    expect(shadowAt("2026-06-01T12:15:00.000Z")).toBeNull();
    expect(shadowAt("2026-06-01T12:20:00.000Z")).toBe(14 * 230);
  });

  it("makes no Shadow decisions while Zaptec is quiet", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: carPluggedIn,
    });
    await report(testServer, exporting(3300), 10 * minute);
    testServer.zaptec.unreachable = true;
    await report(testServer, exporting(3300), 10 * minute);
    testServer.zaptec.unreachable = false;
    await report(testServer, exporting(3300), 10 * minute);

    const day = await timeline(testServer, "2026-06-01");
    const shadowAt = (start: string) =>
      bucketAt(day, start)?.shadowChargerPowerW;

    expect(shadowAt("2026-06-01T12:05:00.000Z")).toBe(14 * 230);
    expect(shadowAt("2026-06-01T12:15:00.000Z")).toBeNull();
    expect(shadowAt("2026-06-01T12:25:00.000Z")).toBe(14 * 230);
  });

  it("calculates today up to now, and further as time goes on", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: carPluggedIn,
    });
    await report(testServer, exporting(3300), 5 * minute);

    const earlier = await timeline(testServer, "2026-06-01");
    await report(testServer, exporting(3300), 5 * minute);
    const later = await timeline(testServer, "2026-06-01");

    expect(bucketAt(earlier, "2026-06-01T12:00:00.000Z")).toMatchObject({
      shadowChargerPowerW: 14 * 230,
    });
    // Only the 12:05 tick, made at the moment of asking.
    expect(bucketAt(earlier, "2026-06-01T12:05:00.000Z")).toMatchObject({
      shadowChargerPowerW: 14 * 230,
    });
    expect(bucketAt(earlier, "2026-06-01T12:10:00.000Z")).toMatchObject({
      shadowChargerPowerW: null,
    });
    expect(bucketAt(later, "2026-06-01T12:10:00.000Z")).toMatchObject({
      shadowChargerPowerW: 14 * 230,
    });
  });

  it("models Charger power with the Phase setting of each moment", async () => {
    const onThreePhases = {
      ...carPluggedIn,
      phaseSetting: 3,
      phaseCurrentsA: { l1: 0, l2: 0, l3: 0 },
    } as const;
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: onThreePhases,
    });
    await report(testServer, exporting(6000), 5 * minute);
    testServer.zaptec.set(carPluggedIn);
    await report(testServer, exporting(6000), 10 * minute);

    const day = await timeline(testServer, "2026-06-01");

    // 8 A on 3 phases; the current hold keeps it at 8 A on 1 phase.
    expect(bucketAt(day, "2026-06-01T12:00:00.000Z")).toMatchObject({
      shadowChargerPowerW: 8 * 230 * 3,
    });
    expect(bucketAt(day, "2026-06-01T12:10:00.000Z")).toMatchObject({
      shadowChargerPowerW: 8 * 230,
    });
  });

  it("logs how long recalculating the day took", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: carPluggedIn,
    });

    await timeline(testServer, "2026-06-01");

    expect(testServer.logs).toContainEqual(
      expect.stringMatching(
        /^Shadow decisions of 2026-06-01 recalculated in \d+ ms$/
      )
    );
  });

  it("lists the day's Manual overrides with the User who sent each", async () => {
    const testServer = await start({
      now: new Date("2026-06-01T12:00:00.000Z"),
      charger: { operationMode: 3, chargerPowerW: 3000 },
    });
    const { zaptec, pollZaptec } = testServer;
    const pause = await sendOverride(testServer, "pause");
    zaptec.set({ operationMode: 5, finalStopActive: true });
    await pollZaptec();
    await testServer.advance(10 * minute);
    zaptec.commandResult = {
      accepted: false,
      code: 528,
      reason: "Charger can't resume in its current state",
    };
    const resume = await sendOverride(testServer, "resume");

    const day = await timeline(testServer, "2026-06-01");
    const yesterday = await timeline(testServer, "2026-05-31");

    expect(day.overrides).toEqual([
      {
        id: pause.id,
        command: "pause",
        status: "confirmed",
        sentAt: "2026-06-01T12:00:00.000Z",
        userName: "Test User",
      },
      {
        id: resume.id,
        command: "resume",
        status: "rejected",
        sentAt: "2026-06-01T12:10:30.000Z",
        userName: "Test User",
      },
    ]);
    expect(yesterday.overrides).toEqual([]);
  });
});
