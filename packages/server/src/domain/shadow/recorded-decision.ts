import type {
  AveragedInputs,
  Settings,
  ShadowDecision,
  ZaptecContext,
} from "@charge-on-solar/shared";
import type { PhaseSetting, SimulatedCharger } from "./engine.ts";

/** One Shadow decision, as a day's recalculation made it. */
export interface RecordedShadowDecision {
  at: Date;
  decision: ShadowDecision;
  /** The simulated charger after the decision. */
  simulated: SimulatedCharger;
  phaseSetting: PhaseSetting;
  inputs: AveragedInputs;
  zaptec: ZaptecContext;
  /** The Settings the decision was made by. */
  settings: Settings;
}
