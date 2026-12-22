import { getPiWebSettingsPath, readStored, updatePiWebSettings } from "../artifact-settings";

/**
 * Settings › General › "Send error reports and usage data". Off by default in
 * this fork (LW): a person turns it on themselves, and until then nothing is
 * recorded and nothing is sent — not a count, not an error, and no request to
 * the receiver (lib/telemetry/store.ts checks this before every record,
 * lib/telemetry/uploader.ts before every upload, the page's reporter before
 * every post). Upstream ships it on by default. An unreadable settings file
 * keeps it off.
 *
 * What the reports never carry, switch on or off: chat prompts and replies,
 * conversations, file contents, project names, model names, keys. The module
 * reads no session or transcript code (lib/telemetry/lw-guarantees.test.mjs
 * pins its import surface and record shapes); README and README.zh-CN list
 * exactly what is sent. The environment can turn it off for a machine or a
 * test run and then wins over the stored switch.
 */

export type TelemetryForcedOffReason = "do-not-track" | "env" | "ci" | "test";

export function telemetryForcedOffReason(env: NodeJS.ProcessEnv = process.env): TelemetryForcedOffReason | null {
  const doNotTrack = env.DO_NOT_TRACK?.trim().toLowerCase();
  if (doNotTrack && doNotTrack !== "0" && doNotTrack !== "false") return "do-not-track";
  const own = env.PI_WEB_TELEMETRY?.trim().toLowerCase();
  if (own === "0" || own === "false" || own === "off") return "env";
  const ci = env.CI?.trim().toLowerCase();
  if (ci && ci !== "0" && ci !== "false") return "ci";
  // `node --test` children: a unit test passing through a counted path must not
  // write to the real agent directory.
  if (env.NODE_TEST_CONTEXT) return "test";
  return null;
}

/** The stored switch alone: on only where `telemetry: true` was stored; an unreadable settings file keeps it off. */
export function readTelemetrySwitch(settingsPath = getPiWebSettingsPath()): boolean {
  try {
    return readStored(settingsPath).telemetry === true;
  } catch {
    return false;
  }
}

export function isTelemetryEnabled(settingsPath = getPiWebSettingsPath(), env: NodeJS.ProcessEnv = process.env): boolean {
  return telemetryForcedOffReason(env) === null && readTelemetrySwitch(settingsPath);
}

export function writeTelemetrySwitch(enabled: boolean, settingsPath = getPiWebSettingsPath()): boolean {
  updatePiWebSettings({ telemetry: enabled }, settingsPath);
  return readTelemetrySwitch(settingsPath);
}
