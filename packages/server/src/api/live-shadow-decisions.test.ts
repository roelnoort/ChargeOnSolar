import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShadowDecisionRecord } from "@charge-on-solar/shared";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import {
  startTestServer,
  type TestServer,
  type TestServerOptions,
} from "../testing/harness.ts";
import {
  carPluggedIn,
  changeSettings,
  type DecisionEvents,
  exporting,
  importing,
  report,
  snapshot,
  timeline,
  watchDecisionEvents,
} from "../testing/shadow.ts";

const minute = 60_000;
const t0 = new Date("2026-06-01T12:00:00.000Z");
const today = "2026-06-01";

let server: TestServer | undefined;
let events: DecisionEvents | undefined;
afterEach(async () => {
  await events?.close();
  await server?.close();
  events = undefined;
  server = undefined;
});

async function start(options: TestServerOptions = {}) {
  server = await startTestServer({ now: t0, ...options });
  events = await watchDecisionEvents(server);
  return server;
}

async function decisions(): Promise<ShadowDecisionRecord[]> {
  if (!events) throw new Error("No server was started");
  return events.received();
}

describe("Shadow decisions on the live stream", () => {
  it("are 'No car' while the car is unplugged", async () => {
    const testServer = await start({
      charger: { ...carPluggedIn, operationMode: 1 },
    });

    await report(testServer, exporting(3300), minute);

    const [first, ...rest] = await decisions();
    expect(rest).toEqual([]);
    expect(first?.at).toBe("2026-06-01T12:01:00.000Z");
    expect(first?.decision).toEqual({ kind: "no-car" });
    expect(first?.chargingCurrentA).toBeNull();
  });

  it("start, change the Charging current and stop as the Surplus comes and goes", async () => {
    const testServer = await start({ charger: carPluggedIn });
    await report(testServer, exporting(3300), minute);
    await report(testServer, exporting(2300), 15 * minute);
    await report(testServer, importing(500), 9 * minute);

    const all = await decisions();
    expect(all).toHaveLength(25);
    const changes = all.filter(({ decision }) => decision.kind !== "hold");
    expect(changes.map(({ at, decision }) => ({ at, decision }))).toEqual([
      {
        at: "2026-06-01T12:01:00.000Z",
        decision: { kind: "start", currentAmps: 14, limitedBy: "surplus" },
      },
      {
        at: "2026-06-01T12:16:00.000Z",
        decision: {
          kind: "change-current",
          currentAmps: 10,
          limitedBy: "surplus",
        },
      },
      {
        // The 10-minute average drops below 6 A worth (1380 W) at 12:20.
        at: "2026-06-01T12:20:00.000Z",
        decision: { kind: "stop", reason: "surplus-too-low" },
      },
    ]);
    expect(all[1]?.decision).toEqual({ kind: "hold", reason: "current-hold" });
    expect(all[1]?.chargingCurrentA).toBe(14);
    expect(all.at(-1)?.chargingCurrentA).toBeNull();
  });

  it("are made once per tick, however often the P1 meter reports", async () => {
    const testServer = await start({ charger: carPluggedIn });
    for (let second = 0; second < 3 * 60; second++) {
      testServer.p1.send(exporting(3300));
      await testServer.advance(1000);
    }

    expect((await decisions()).map(({ at }) => at)).toEqual([
      "2026-06-01T12:01:00.000Z",
      "2026-06-01T12:02:00.000Z",
      "2026-06-01T12:03:00.000Z",
    ]);
  });

  it("wait while the Surplus is unknown", async () => {
    const { p1, advance, logs } = await start({
      charger: { ...carPluggedIn, chargerPowerW: null },
    });
    p1.send(exporting(3300));

    await advance(2 * minute);

    expect(await decisions()).toEqual([]);
    expect(
      logs.filter((line) => line.startsWith("No Shadow decision"))
    ).toEqual(["No Shadow decision: the Surplus is unknown"]);
  });

  it("carry the minute's averaged inputs, Zaptec's own state, the rules version and the Settings", async () => {
    const { p1, advance } = await start({
      charger: {
        ...carPluggedIn,
        chargingCurrentSetA: 13,
        enabledFeatures: 5,
        surplusModeActive: false,
      },
    });
    p1.send(exporting(3000));
    await advance(30_000);
    p1.send(exporting(2000));
    await advance(30_000);

    const [made] = await decisions();

    expect(made?.inputs).toEqual({
      surplusW: 2500,
      netPowerW: -2500,
      solarProductionW: null,
      chargerPowerW: 0,
      fuseHeadroomA: expect.closeTo(25 + 2500 / 230, 6),
      startWindowSurplusW: 2500,
      stopWindowSurplusW: 2500,
      // Zaptec was last read at 12:00:30.
      dataAgeMs: { p1: 30_000, charger: 30_000, solar: null },
    });
    expect(made?.zaptec).toEqual({
      availableCurrentMode: 2,
      enabledFeatures: 5,
      surplusModeActive: false,
      chargeCurrentSetA: 13,
    });
    expect(made?.rulesVersion).toBe(1);
    expect(made?.settings).toMatchObject({
      solarMode: "solar-only",
      mainFuseAmps: 25,
      startWindowMinutes: 5,
      stopWindowMinutes: 10,
    });
  });

  it("are 'car not accepting' once the car has finished charging", async () => {
    const testServer = await start({
      charger: { ...carPluggedIn, operationMode: 5, finalStopActive: false },
    });

    await report(testServer, exporting(3300), minute);

    const [made] = await decisions();
    expect(made?.decision).toEqual({ kind: "car-not-accepting" });
    expect(made?.chargingCurrentA).toBeNull();
  });

  it("are paused, with what would happen without the pause, while the charger is paused", async () => {
    const testServer = await start({
      charger: { ...carPluggedIn, operationMode: 5, finalStopActive: true },
    });

    await report(testServer, exporting(3300), minute);

    expect((await decisions())[0]?.decision).toEqual({
      kind: "paused",
      underlying: { kind: "start", currentAmps: 14, limitedBy: "surplus" },
    });
  });

  it("wait for the data they need", async () => {
    const { advance, logs } = await start({ charger: carPluggedIn });

    await advance(2 * minute);

    expect(await decisions()).toEqual([]);
    expect(
      logs.filter((line) => line.startsWith("No Shadow decision"))
    ).toEqual(["No Shadow decision: no Reading from the P1 meter yet"]);
  });

  it("cannot be listed: GET /api/shadow/decisions answers like any unknown route", async () => {
    const { requestSignedIn } = await start();

    const listed = await requestSignedIn(
      "/api/shadow/decisions?from=2026-06-01T00:00:00.000Z&to=2026-06-02T00:00:00.000Z"
    );
    const unknown = await requestSignedIn("/api/no-such-route");

    expect(listed.status).toBe(unknown.status);
    expect(await listed.text()).toBe(await unknown.text());
  });

  it("cannot be listed without a time window either", async () => {
    const { requestSignedIn } = await start();

    const listed = await requestSignedIn("/api/shadow/decisions");
    const unknown = await requestSignedIn("/api/no-such-route");

    expect(listed.status).toBe(unknown.status);
    expect(await listed.text()).toBe(await unknown.text());
  });

  it("carry the Phase setting of a charger on 3 phases", async () => {
    const testServer = await start({
      charger: { ...carPluggedIn, phaseSetting: 3 },
    });

    // 6000 W over 3 phases of 230 V is 8.7 A per phase.
    await report(testServer, exporting(6000), minute);

    const [made] = await decisions();
    expect(made?.decision).toEqual({
      kind: "start",
      currentAmps: 8,
      limitedBy: "surplus",
    });
    expect(made?.phaseSetting).toBe(3);
    expect(made?.chargingCurrentA).toBe(8);
  });
});

describe("The Shadow decision card", () => {
  it("is the last decision of today's day timeline", async () => {
    const testServer = await start({ charger: carPluggedIn });
    await report(testServer, exporting(3300), minute);
    await report(testServer, exporting(2300), 15 * minute);
    await report(testServer, importing(500), 4 * minute);

    const card = (await snapshot(testServer)).shadowDecision;
    const day = await timeline(testServer, today);

    expect(card?.at).toBe("2026-06-01T12:20:00.000Z");
    expect(card?.decision).toEqual({ kind: "stop", reason: "surplus-too-low" });
    expect(day.shadowSwitches.at(-1)).toEqual({
      at: card?.at,
      kind: "stop",
      currentA: 10,
    });
    // 12:20 is the only decision in its bucket so far.
    expect(day.buckets.find(({ start }) => start === card?.at)).toMatchObject({
      shadowChargerPowerW: 0,
    });
  });

  it("follows the day timeline's Charging current tick by tick", async () => {
    const testServer = await start({ charger: carPluggedIn });
    await report(testServer, exporting(3300), 5 * minute);

    const card = (await snapshot(testServer)).shadowDecision;
    const day = await timeline(testServer, today);

    expect(card?.at).toBe("2026-06-01T12:05:00.000Z");
    expect(card?.chargingCurrentA).toBe(14);
    expect(
      day.buckets.find(({ start }) => start === card?.at)?.shadowChargerPowerW
    ).toBe(14 * 230);
    expect((await decisions()).at(-1)).toEqual(card);
  });

  it("gets no new decision while the P1 meter is quiet", async () => {
    const testServer = await start({ charger: carPluggedIn });
    await report(testServer, exporting(3300), 10 * minute);
    await testServer.advance(10 * minute);

    const card = (await snapshot(testServer)).shadowDecision;
    const made = await decisions();

    // The last Reading came at 12:09:50, so 12:11 is the last tick it counts for.
    expect(card?.at).toBe("2026-06-01T12:11:00.000Z");
    expect(made.at(-1)?.at).toBe("2026-06-01T12:11:00.000Z");
    expect(testServer.logs).toContain(
      "No Shadow decision: the P1 meter has been quiet for more than 2 minutes"
    );
  });

  it("gets no new decision while Zaptec is quiet", async () => {
    const testServer = await start({ charger: carPluggedIn });
    await report(testServer, exporting(3300), 5 * minute);
    testServer.zaptec.unreachable = true;
    await report(testServer, exporting(3300), 10 * minute);

    const made = await decisions();

    // Zaptec was last read at 12:05, so 12:07 is the last tick it counts for.
    expect(made.at(-1)?.at).toBe("2026-06-01T12:07:00.000Z");
    expect((await snapshot(testServer)).shadowDecision?.at).toBe(
      "2026-06-01T12:07:00.000Z"
    );
    expect(testServer.logs).toContain(
      "No Shadow decision: Zaptec has been quiet for more than 2 minutes"
    );
  });

  it("and today's Shadow chart are the same after a restart", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "shadow-restart-"));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const before = await start({ dataDir, charger: carPluggedIn });
    await report(before, exporting(3300), 3 * minute);
    const cardBefore = (await snapshot(before)).shadowDecision;
    const dayBefore = await timeline(before, today);
    await events?.close();
    await before.close();

    server = await startTestServer({
      now: before.clock.now(),
      dataDir,
      charger: carPluggedIn,
    });

    expect(cardBefore?.decision.kind).toBe("hold");
    expect((await snapshot(server)).shadowDecision).toEqual(cardBefore);
    const dayAfter = await timeline(server, today);
    expect(dayAfter.shadowSwitches).toEqual(dayBefore.shadowSwitches);
    expect(
      dayAfter.buckets.map((bucket) => bucket.shadowChargerPowerW)
    ).toEqual(dayBefore.buckets.map((bucket) => bucket.shadowChargerPowerW));
  });

  it("is not there before the first tick", async () => {
    const testServer = await start({ charger: carPluggedIn });

    await report(testServer, exporting(3300), 50_000);

    expect((await snapshot(testServer)).shadowDecision).toBeNull();
  });

  it("is recalculated after a restart with the Settings saved before it", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "shadow-restart-"));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const before = await start({ dataDir, charger: carPluggedIn });
    // Below the 1380 W that 6 A on 1 phase needs.
    await report(before, exporting(1000), 3 * minute);
    await changeSettings(before, { solarMode: "all-solar" });
    await events?.close();
    await before.close();

    server = await startTestServer({
      now: before.clock.now(),
      dataDir,
      charger: carPluggedIn,
    });

    const card = (await snapshot(server)).shadowDecision;
    expect(card?.at).toBe("2026-06-01T12:03:00.000Z");
    expect(card?.chargingCurrentA).toBe(6);
    expect(card?.settings.solarMode).toBe("all-solar");
  });

  it("starts the new day from No car at midnight", async () => {
    // 23:50 in Amsterdam on summer time: UTC+2.
    const testServer = await start({
      now: new Date("2026-05-31T21:50:00.000Z"),
      charger: carPluggedIn,
    });

    await report(testServer, exporting(3300), 12 * minute);

    const afterMidnight = (await decisions()).filter(
      ({ at }) => at >= "2026-05-31T22:00:00.000Z"
    );
    expect(afterMidnight[0]?.at).toBe("2026-05-31T22:01:00.000Z");
    expect(afterMidnight[0]?.decision).toEqual({
      kind: "start",
      currentAmps: 14,
      limitedBy: "surplus",
    });
    expect((await snapshot(testServer)).shadowDecision?.at).toBe(
      "2026-05-31T22:02:00.000Z"
    );
  });
});
