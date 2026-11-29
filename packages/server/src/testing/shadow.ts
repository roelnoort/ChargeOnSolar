// Helpers for tests about Shadow decisions, through the HTTP API: the live
// snapshot, the live stream and the day timeline.
import {
  csrfHeader,
  type DayTimeline,
  dayTimeline,
  dayTimelinePath,
  decisionEvent,
  type LiveSnapshot,
  livePath,
  liveSnapshot,
  liveStreamPath,
  type Settings,
  type ShadowDecisionRecord,
  settings,
  settingsPath,
  shadowDecisionRecord,
} from "@charge-on-solar/shared";
import type { FakeReading } from "./fake-p1-client.ts";
import type { TestServer } from "./harness.ts";
import { readSse } from "./sse.ts";

const second = 1000;

/** The P1 meter reporting the same Reading for a while, every 10 seconds. */
export async function report(
  server: TestServer,
  reading: FakeReading,
  milliseconds: number
) {
  for (let left = milliseconds; left > 0; left -= 10 * second) {
    server.p1.send(reading);
    await server.advance(Math.min(left, 10 * second));
  }
}

/** Exporting: the P1 meter reports current without a sign; the power has it. */
export function exporting(watts: number): FakeReading {
  return {
    netPowerW: -watts,
    phases: { l1: { powerW: -watts, currentA: watts / 230, voltageV: 230 } },
  };
}

export function importing(watts: number): FakeReading {
  return {
    netPowerW: watts,
    phases: { l1: { powerW: watts, currentA: watts / 230, voltageV: 230 } },
  };
}

/** A Go 2 on 1 phase, up to 16 A, with a car plugged in and asking for charge. */
export const carPluggedIn = {
  operationMode: 2,
  chargerPowerW: 0,
  phaseSetting: 1,
  maxCurrentA: 16,
  phaseCurrentsA: { l1: 0, l2: 0, l3: 0 },
  availableCurrentMode: 2,
} as const;

export interface DecisionEvents {
  /** Every decision event that has arrived since the stream opened. */
  received(): Promise<ShadowDecisionRecord[]>;
  close(): Promise<void>;
}

/** Opens the live stream and keeps each `decision` event it sends. */
export async function watchDecisionEvents(
  server: TestServer
): Promise<DecisionEvents> {
  const response = await server.requestSignedIn(liveStreamPath);
  if (response.status !== 200) {
    throw new Error(`The live stream answered ${response.status}`);
  }
  const reader = readSse(response);
  const decisions: ShadowDecisionRecord[] = [];
  return {
    async received() {
      for (let event = await reader.next(20); event; ) {
        if (event.event === decisionEvent) {
          decisions.push(shadowDecisionRecord.parse(JSON.parse(event.data)));
        }
        event = await reader.next(20);
      }
      return [...decisions];
    },
    close: () => reader.close(),
  };
}

export async function snapshot(server: TestServer): Promise<LiveSnapshot> {
  const response = await server.requestSignedIn(livePath);
  if (response.status !== 200) {
    throw new Error(`The live snapshot answered ${response.status}`);
  }
  return liveSnapshot.parse(await response.json());
}

export async function timeline(
  server: TestServer,
  day: string
): Promise<DayTimeline> {
  const response = await server.requestSignedIn(
    `${dayTimelinePath}?day=${day}`
  );
  if (response.status !== 200) {
    throw new Error(`The day timeline answered ${response.status}`);
  }
  return dayTimeline.parse(await response.json());
}

/** Saves the Settings through the settings API, changed as given. */
export async function changeSettings(
  server: TestServer,
  changes: Partial<Settings>
) {
  const current = settings.parse(
    await (await server.requestSignedIn(settingsPath)).json()
  );
  const response = await server.requestSignedIn(settingsPath, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      [csrfHeader.name]: csrfHeader.value,
    },
    body: JSON.stringify({ ...current, ...changes }),
  });
  if (response.status !== 200) {
    throw new Error(`Saving the Settings answered ${response.status}`);
  }
}
