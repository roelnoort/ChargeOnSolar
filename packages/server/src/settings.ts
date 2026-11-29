// The Settings the Shadow runner decides with. Kept in app state, so they
// survive a restart; until a User changes them, the defaults hold.
import type { Settings } from "@charge-on-solar/shared";
import type { Clock } from "./clock.ts";
import { defaultShadowSettings } from "./domain/shadow/engine.ts";
import type { Storage } from "./storage/index.ts";

export interface SettingsStore {
  current(): Settings;
  update(next: Settings): Promise<void>;
  /**
   * Calls `listener` after every update, which waits for it. Returns a
   * function that stops it.
   */
  onChange(listener: (settings: Settings) => Promise<void>): () => void;
}

export const defaultTickIntervalSeconds = 60;

export function defaultSettings(
  mainFuseAmps: number,
  tickIntervalSeconds = defaultTickIntervalSeconds
): Settings {
  return {
    ...defaultShadowSettings,
    mainFuseAmps,
    tickIntervalSeconds,
  };
}

export async function loadSettings({
  storage,
  clock,
  defaults,
}: {
  storage: Storage;
  clock: Clock;
  defaults: Settings;
}): Promise<SettingsStore> {
  let current = (await storage.readSettings()) ?? defaults;
  const listeners = new Set<(settings: Settings) => Promise<void>>();
  return {
    current: () => current,
    async update(next) {
      await storage.saveSettings(next, clock.now());
      current = next;
      await Promise.all([...listeners].map((listener) => listener(next)));
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
