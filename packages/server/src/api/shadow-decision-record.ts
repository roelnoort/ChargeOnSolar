import type { ShadowDecisionRecord } from "@charge-on-solar/shared";
import { shadowRulesVersion } from "../domain/shadow/engine.ts";
import type { RecordedShadowDecision } from "../domain/shadow/recorded-decision.ts";

/** A Shadow decision as the live snapshot and the live stream send it. */
export function toShadowDecisionRecord({
  at,
  decision,
  simulated,
  phaseSetting,
  inputs,
  zaptec,
  settings,
}: RecordedShadowDecision): ShadowDecisionRecord {
  return {
    at: at.toISOString(),
    decision,
    chargingCurrentA: simulated.currentAmps,
    phaseSetting,
    inputs,
    zaptec,
    rulesVersion: shadowRulesVersion,
    settings,
  };
}
