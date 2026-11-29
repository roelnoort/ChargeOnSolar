import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ShadowDecision,
  type ShadowDecisionRecord,
  shadowDecisionsPath,
} from "@charge-on-solar/shared";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { noCar, stampShadowSettings } from "../domain/shadow/engine.ts";
import { defaultSettings } from "../settings.ts";
import {
  startTestServer,
  type TestServer,
  type TestServerOptions,
} from "../testing/harness.ts";
import {
  carPluggedIn,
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

/** One line per run of the same Shadow decision, at its first minute. */
function summarize(records: ShadowDecisionRecord[]): string[] {
  const lines: string[] = [];
  let previous = "";
  for (const { at, decision } of records) {
    const described = describeDecision(decision);
    if (described === previous) continue;
    previous = described;
    lines.push(`${at.slice(11, 16)} ${described}`);
  }
  return lines;
}

function describeDecision(decision: ShadowDecision): string {
  switch (decision.kind) {
    case "start":
    case "change-current":
      return `${decision.kind} ${decision.currentAmps} A (${decision.limitedBy})`;
    case "stop":
    case "hold":
      return `${decision.kind} (${decision.reason})`;
    case "paused":
      return `paused, would ${describeDecision(decision.underlying)}`;
    case "no-car":
    case "car-not-accepting":
      return decision.kind;
  }
}

describe("Shadow decisions", () => {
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

  it("follow one charge session through a sunny hour with the default Settings", async () => {
    // No Surplus until 12:06, 2400 W of Surplus until 12:46, then 500 W;
    // unplugged at 12:53.
    const testServer = await start({ charger: carPluggedIn });
    await report(testServer, exporting(0), 6 * minute);
    await report(testServer, exporting(2400), 40 * minute);
    await report(testServer, exporting(500), 7 * minute);
    testServer.zaptec.set({ ...carPluggedIn, operationMode: 1 });
    await report(testServer, exporting(500), minute);

    expect(summarize(await decisions())).toEqual([
      "12:01 hold (surplus-too-low)",
      // The 10-minute average still holds the Surplus-less minutes before 12:06.
      "12:09 start 6 A (surplus)",
      "12:10 hold (minimum-on-time)",
      "12:12 hold (current-hold)",
      "12:24 change-current 10 A (surplus)",
      "12:25 hold (within-dead-band)",
      "12:47 change-current 8 A (surplus)",
      "12:48 hold (current-hold)",
      "12:52 stop (surplus-too-low)",
      "12:53 hold (surplus-too-low)",
      "12:54 no-car",
    ]);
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

  it("carry the minute's averaged inputs, Zaptec's own state and the stamped settings", async () => {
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

  it("are rejected without a time window", async () => {
    await start();

    const response = await server?.requestSignedIn(shadowDecisionsPath);

    expect(response?.status).toBe(400);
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

  it("is not kept in the Shadow decisions table", async () => {
    const testServer = await start({ charger: carPluggedIn });

    await report(testServer, exporting(3300), 3 * minute);

    expect((await decisions()).length).toBe(3);
    expect(
      await testServer.storage.listShadowDecisions({
        from: new Date(0),
        to: new Date(t0.getTime() + 24 * 60 * minute),
        limit: 100,
      })
    ).toEqual([]);
  });

  it("is not read from the Shadow decisions table", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "shadow-table-"));
    onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
    const first = await startTestServer({ now: t0, dataDir });
    await first.storage.recordShadowDecision({
      at: new Date(t0.getTime() - minute),
      decision: { kind: "no-car" },
      simulated: noCar,
      phaseSetting: 1,
      inputs: {
        surplusW: null,
        netPowerW: null,
        solarProductionW: null,
        chargerPowerW: null,
        fuseHeadroomA: null,
        startWindowSurplusW: null,
        stopWindowSurplusW: null,
        dataAgeMs: { p1: null, charger: null, solar: null },
      },
      zaptec: {
        availableCurrentMode: null,
        enabledFeatures: null,
        surplusModeActive: null,
        chargeCurrentSetA: null,
      },
      stamp: stampShadowSettings(defaultSettings(25)),
    });
    await first.close();

    server = await startTestServer({
      now: new Date(t0.getTime() + minute),
      dataDir,
      charger: carPluggedIn,
    });

    expect((await snapshot(server)).shadowDecision).toBeNull();
  });
});
