/**
 * Lifecycle event parsing for the Even Hub bridge.
 *
 * Two sources:
 *  1. `onDeviceStatusChanged` — device connect/disconnect, wearing, battery. Covers the
 *     ring as well as the glasses; statuses known to belong to another device are ignored.
 *  2. `onEvenHubEvent` filtered to `sysEvent.eventType` 4..7 — foreground enter/exit,
 *     abnormal exit, system exit.
 *
 * Game input events (clicks, scrolls, double-clicks) are forwarded to a separate
 * callback so the controller can keep input handling independent from lifecycle
 * state-machine concerns.
 *
 * Protobuf strips zero-value fields, so eventType=0 (CLICK_EVENT) and similar
 * may arrive as undefined. Use nullish coalescing throughout.
 */
import {
  DeviceConnectType,
  DeviceModel,
  EventSourceType,
  OsEventTypeList,
  type DeviceStatus,
  type EvenAppBridge,
  type EvenHubEvent,
} from "@evenrealities/even_hub_sdk";
import { keepOutOfLog } from "../debug/console";
import { TIMEOUT_DEVICE_INFO_MS, TransportTimeoutError, withTimeout } from "./transport";

export type LifecycleEventName =
  | "foregroundEnter"
  | "foregroundExit"
  | "abnormalExit"
  | "systemExit";

export type LifecycleEventListener = (name: LifecycleEventName) => void;
export type InputEventListener = (event: EvenHubEvent) => void;
export type ConnectionState = "unknown" | "connecting" | "connected" | "disconnected" | "failed";
export type ConnectionListener = (state: ConnectionState, status: DeviceStatus | null) => void;

export function parseLifecycleEvent(event: EvenHubEvent): LifecycleEventName | null {
  const sys = event.sysEvent;
  if (!sys) return null;
  const eventType = sys.eventType ?? 0;
  switch (eventType) {
    case OsEventTypeList.FOREGROUND_ENTER_EVENT:
      return "foregroundEnter";
    case OsEventTypeList.FOREGROUND_EXIT_EVENT:
      return "foregroundExit";
    case OsEventTypeList.ABNORMAL_EXIT_EVENT:
      return "abnormalExit";
    case OsEventTypeList.SYSTEM_EXIT_EVENT:
      return "systemExit";
    default:
      return null;
  }
}

function mapConnectionState(status: DeviceStatus): ConnectionState {
  switch (status.connectType) {
    case DeviceConnectType.Connected:
      return "connected";
    case DeviceConnectType.Connecting:
      return "connecting";
    case DeviceConnectType.Disconnected:
      return "disconnected";
    case DeviceConnectType.ConnectionFailed:
      return "failed";
    case DeviceConnectType.None:
    default:
      return "unknown";
  }
}

/** Ground truth for overlays, the exit dialog and backgrounding: what fires, and when. */
function logSysEvent(sys: NonNullable<EvenHubEvent["sysEvent"]>): void {
  const eventType = sys.eventType ?? 0;
  if (eventType === OsEventTypeList.IMU_DATA_REPORT) return;
  const source = sys.eventSource ? ` from ${EventSourceType[sys.eventSource]}` : "";
  const reason = sys.systemExitReasonCode ? ` reason=${sys.systemExitReasonCode}` : "";
  console.log(`[HoppyRoads][Sys] ${OsEventTypeList[eventType]} (${eventType})${source}${reason}`);
}

function isDown(state: ConnectionState): boolean {
  return state === "disconnected" || state === "failed";
}

/**
 * Serial of the connected glasses, or "" when the host doesn't tell in time.
 *
 * That it equals the `sn` in the glasses' statuses is what the SDK's own
 * `DeviceInfo.updateStatus` assumes; it has not been seen on hardware. If it
 * differs, the glasses' statuses are taken for another device's and ignored.
 */
async function readGlassesSn(bridge: EvenAppBridge): Promise<string> {
  try {
    const info = await withTimeout(bridge.getDeviceInfo(), TIMEOUT_DEVICE_INFO_MS, "deviceInfo");
    keepOutOfLog(info?.sn ?? "");
    const sn = info && DeviceModel.isGlasses(info.model) ? info.sn : "";
    const detail = !info ? " (no device info)" : ` (model ${info.model})`;
    console.log(`[HoppyRoads][Lifecycle] serial lookup: ${sn ? "found" : "empty"}${detail}`);
    return sn;
  } catch (err) {
    // Not the error itself: it comes from the host and might quote the serial.
    const outcome = err instanceof TransportTimeoutError ? "timed out" : "failed";
    console.warn(`[HoppyRoads][Lifecycle] serial lookup: ${outcome}`);
    return "";
  }
}

export interface LifecycleSourceOptions {
  onLifecycle: LifecycleEventListener;
  onInput: InputEventListener;
  onConnection: ConnectionListener;
}

export interface LifecycleSource {
  /** Last reported connection state. Defaults to "unknown" until first event. */
  getConnectionState(): ConnectionState;
  /**
   * Back to "unknown": the last reported state was disproved (e.g. by input from
   * the glasses), so the next status counts as news even if it repeats that state.
   */
  forgetConnectionState(): void;
  /**
   * Ask the host for the glasses' serial (once). Left to the caller so that this
   * SDK call doesn't overlap the first page setup.
   */
  lookUpGlasses(): void;
  destroy(): void;
}

/**
 * Wire all bridge event sources into the supplied listeners. Returns a handle
 * with a single `destroy()` to tear them all down.
 *
 * In preview mode (`bridge === null`), this is a no-op handle.
 */
export function createLifecycleSource(
  bridge: EvenAppBridge | null,
  options: LifecycleSourceOptions,
): LifecycleSource {
  let connectionState: ConnectionState = "unknown";
  let glassesSn = "";
  // Latest status per serial, oldest first, until the lookup settled; then null.
  let earlyStatuses: DeviceStatus[] | null = [];
  let lookupStarted = false;
  let destroyed = false;
  const unsubscribers: Array<() => void> = [];
  // For the log, which names devices by the order they were first heard of.
  const otherSns: string[] = [];

  /** Whose status it is, without giving away the serial. */
  function deviceLabel(sn: string): string {
    if (!sn) return "no serial";
    if (sn === glassesSn) return "glasses";
    if (!otherSns.includes(sn)) otherSns.push(sn);
    return `other device ${otherSns.indexOf(sn) + 1}`;
  }

  function logStatus(status: DeviceStatus): void {
    keepOutOfLog(status.sn);
    console.log(
      `[HoppyRoads][Status] ${deviceLabel(status.sn)}: connectType=${status.connectType} ` +
        `isWearing=${status.isWearing} isInCase=${status.isInCase} battery=${status.batteryLevel}` +
        (isForeign(status) ? " (ignored)" : ""),
    );
  }

  // Only a status that names a different serial is foreign. Without both
  // serials it may be the glasses, so it counts.
  function isForeign(status: DeviceStatus): boolean {
    return glassesSn !== "" && !!status.sn && status.sn !== glassesSn;
  }

  function reportConnection(next: ConnectionState, status: DeviceStatus | null): void {
    if (next === connectionState) return;
    connectionState = next;
    try {
      options.onConnection(connectionState, status);
    } catch (err) {
      console.error("[HoppyRoads][Lifecycle] onConnection handler threw", err);
    }
  }

  // The serial arrives after the first statuses may have been acted on. If
  // another device's status decided whether the link counts as down, correct it.
  function settleGlassesSn(sn: string): void {
    const early = earlyStatuses ?? [];
    earlyStatuses = null;
    if (otherSns.includes(sn)) {
      console.log(`[HoppyRoads][Lifecycle] ${deviceLabel(sn)} was the glasses`);
    }
    glassesSn = sn;
    if (!early.some(isForeign)) return;
    const own = early.filter((status) => !isForeign(status)).pop() ?? null;
    const ownState = own ? mapConnectionState(own) : "unknown";
    if (isDown(ownState) === isDown(connectionState)) return;
    // Nothing heard from the glasses themselves: assume connected, as at startup.
    reportConnection(ownState === "unknown" ? "connected" : ownState, own);
  }

  if (bridge) {
    try {
      const unsub = bridge.onEvenHubEvent((event) => {
        if (event.sysEvent) logSysEvent(event.sysEvent);
        const lifecycleName = parseLifecycleEvent(event);
        if (lifecycleName) {
          try {
            options.onLifecycle(lifecycleName);
          } catch (err) {
            console.error("[HoppyRoads][Lifecycle] onLifecycle handler threw", err);
          }
          return;
        }
        try {
          options.onInput(event);
        } catch (err) {
          console.error("[HoppyRoads][Lifecycle] onInput handler threw", err);
        }
      });
      unsubscribers.push(unsub);
    } catch (err) {
      console.error("[HoppyRoads][Lifecycle] onEvenHubEvent subscribe failed", err);
    }

    try {
      const unsub = bridge.onDeviceStatusChanged((status) => {
        logStatus(status);
        if (isForeign(status)) return;
        if (earlyStatuses) {
          earlyStatuses = [...earlyStatuses.filter((early) => early.sn !== status.sn), status];
        }
        reportConnection(mapConnectionState(status), status);
      });
      unsubscribers.push(unsub);
    } catch (err) {
      console.error("[HoppyRoads][Lifecycle] onDeviceStatusChanged subscribe failed", err);
    }
  }

  return {
    getConnectionState() {
      return connectionState;
    },
    forgetConnectionState() {
      connectionState = "unknown";
      if (earlyStatuses) earlyStatuses = [];
    },
    lookUpGlasses() {
      if (!bridge || lookupStarted || destroyed) return;
      lookupStarted = true;
      void readGlassesSn(bridge).then((sn) => {
        if (!destroyed) settleGlassesSn(sn);
      });
    },
    destroy() {
      destroyed = true;
      while (unsubscribers.length > 0) {
        const fn = unsubscribers.pop();
        if (!fn) continue;
        try {
          fn();
        } catch (err) {
          console.error("[HoppyRoads][Lifecycle] unsubscribe threw", err);
        }
      }
    },
  };
}
