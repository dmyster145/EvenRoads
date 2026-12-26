/**
 * Lifecycle controller: the single state machine wiring bridge events
 * (lifecycle, connection, input) and transport health into runtime control
 * (pause / resume / page-setup) plus the exit flow.
 *
 * State transitions:
 *  - FOREGROUND_EXIT / disconnect / degraded → runtime.pause(), transport.discardInFlight()
 *  - FOREGROUND_ENTER / reconnect → reset mapper, rebuildPage (or setupPage if first
 *    boot), then runtime.resume(), which waits until the page is set up
 *  - Player input while paused by a disconnect → same recovery as reconnect; that
 *    input is not played. A wrong or missing status can't leave the game paused.
 *    The same goes for a FOREGROUND_EXIT that may be a late "No" on the exit dialog.
 *  - FOREGROUND_ENTER while already showing → a system overlay (a message, the
 *    system menu) covers the game: pause. The paired FOREGROUND_EXIT means it is
 *    gone: set the page up and resume. A real background comes the other way
 *    round, EXIT to leave and ENTER to return. (Seen on hardware, 2026-12-26.)
 *  - ABNORMAL_EXIT / SYSTEM_EXIT → terminal cleanup (no auto-reconnect)
 *  - Double-tap while alive: on the home row → requestExit (system dialog);
 *    off the home row (in traffic) → two hops. Crashed/paused → restart.
 *
 * Page setup retry policy (8 attempts, exponential backoff):
 *  - 500, 1000, 2000, 4000, 4000, 4000, 4000, 4000 ms between attempts
 *  - 'permanent' result → no retries (set data-bridge-state="failed")
 *  - Reconnect resets the attempt budget
 *  - Attempt 1 uses createStartUpPageContainer; attempts 2+ use rebuildPageContainer
 *    (the SDK requires createStartUp is one-shot per session).
 */
import type { EvenHubEvent } from "@evenrealities/even_hub_sdk";
import type { RoadsBridge } from "../evenhub/bridge";
import type { LifecycleEventName, ConnectionState } from "../evenhub/lifecycle";
import { composeRebuildPage, composeStartupPage } from "../evenhub/page";
import type { Runtime } from "./runtime";
import { mapEvenHubEventToInput } from "../input/mapper";
import { resetInputMapperState } from "../input/mapper";

const PAGE_SETUP_BACKOFFS_MS = [500, 1000, 2000, 4000, 4000, 4000, 4000, 4000];
const DOUBLE_TAP_LIFECYCLE_TYPE = 3; // OsEventTypeList.DOUBLE_CLICK_EVENT
// Firmware can emit several DOUBLE_CLICK events for one physical double-tap.
// Collapse them here so a single gesture can't both restart (crashed) and
// then re-trigger as an exit (the restart flips runState to "alive" between
// the duplicate events). Wider than the mapper's 20ms scroll/tap window
// because the decision here (restart vs exit) is state-changing.
const DOUBLE_TAP_ACTION_DEDUPE_MS = 600;
// Observed exit-dialog event sequence (from on-device logs):
//   double-tap → shutDownPageContainer(1) returns true (dialog shown)
//   → FOREGROUND_ENTER (sys=4)  : host cleared the page; we rebuild it here
//   → [user decides; game runs] → FOREGROUND_EXIT (sys=5) when "No" is tapped
//   → (or SYSTEM_EXIT sys=7 when "Yes" is tapped)
// So for the exit dialog the polarity is INVERTED vs a genuine background:
// FOREGROUND_EXIT means "dialog dismissed, keep running", NOT "app backgrounded".
// While an exit request is pending we must not pause on FOREGROUND_EXIT.
// Safety cap so a stuck flag can't suppress a later genuine background pause.
const EXIT_DIALOG_MAX_MS = 20_000;
// The firmware can report one transition twice, about 50-100 ms apart. Taken for
// two, the second EXIT of an overlay or of a "No" would look like a background.
const FOREGROUND_EVENT_DEDUPE_MS = 600;
// A FOREGROUND_ENTER this soon after the first page setup may just be the app
// coming up, so it doesn't pause the game.
const LAUNCH_FOREGROUND_MS = 3000;
// The tap that dismisses an overlay may reach us just before the overlay's EXIT.
const OVERLAY_EXIT_AFTER_INPUT_MS = 1000;
// A `degraded` signal (3 consecutive transport timeouts) pauses the runtime to
// shed BLE load. The only other clear/resume path is a connection-state
// transition, and onDeviceStatusChanged fires only on transitions — a link
// that is slow but still nominally "connected" never transitions, so without
// this the game would stay paused forever (the freeze that worsens with
// level). After each degrade we self-recover on a capped backoff: clear
// degraded and resume; if the link is still bad the next timeouts re-degrade
// and we back off further.
const DEGRADED_RECOVERY_BACKOFFS_MS = [3000, 6000, 12000, 20000];

type BridgeStateAttr = "idle" | "connecting" | "ready" | "degraded" | "disconnected" | "failed";

export interface LifecycleControllerOptions {
  bridge: RoadsBridge;
  runtime: Runtime;
}

export interface LifecycleController {
  start(): void;
  destroy(): Promise<void>;
  requestExit(): Promise<void>;
}

export function createLifecycleController(
  options: LifecycleControllerOptions,
): LifecycleController {
  const { bridge, runtime } = options;
  let terminal = false;
  let setupInFlight = false;
  let setupAttempts = 0;
  let setupRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pageEverSetUp = false;
  // The current page was confirmed by the host and nothing since suggests it is gone.
  let pageLive = false;
  // Set by a disconnected/failed status until the link is known to be back.
  let connectionLost = false;
  let pausedInBackground = false;
  let degradedActive = false;
  let unsubscribeTransportDegraded: (() => void) | null = null;
  let started = false;
  let lastDoubleTapActionAtMs = 0;
  let exitInFlight = false;
  let exitDialogPending = false;
  let exitDialogTimer: ReturnType<typeof setTimeout> | null = null;
  // The exit dialog went unanswered for EXIT_DIALOG_MAX_MS, or input arrived although
  // an overlay had not reported its end. So the next FOREGROUND_EXIT is either that
  // late dismissal or a real background. It pauses, but input may end it.
  let exitMayBeDismissal = false;
  // An overlay appeared; the next FOREGROUND_EXIT is its end, not a background.
  let overlayActive = false;
  // ... and the game is paused for it. Not the case for one during launch.
  let overlayHoldsGame = false;
  let overlayEndedByInputAtMs = -Infinity;
  let firstPageReadyAtMs: number | null = null;
  let lastForegroundEvent: LifecycleEventName | null = null;
  let lastForegroundEventAtMs = 0;
  let degradedRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let degradedRecoveryAttempts = 0;

  function clearExitDialogPending(): void {
    exitDialogPending = false;
    if (exitDialogTimer !== null) {
      clearTimeout(exitDialogTimer);
      exitDialogTimer = null;
    }
  }

  function clearDegradedRecoveryTimer(): void {
    if (degradedRecoveryTimer !== null) {
      clearTimeout(degradedRecoveryTimer);
      degradedRecoveryTimer = null;
    }
  }

  function setBridgeStateAttr(value: BridgeStateAttr): void {
    if (typeof document !== "undefined" && document.body) {
      document.body.setAttribute("data-bridge-state", value);
    }
  }

  function clearSetupRetryTimer(): void {
    if (setupRetryTimer !== null) {
      clearTimeout(setupRetryTimer);
      setupRetryTimer = null;
    }
  }

  function scheduleSetupRetry(): void {
    if (terminal) return;
    if (setupAttempts >= PAGE_SETUP_BACKOFFS_MS.length) {
      console.error("[HoppyRoads][Controller] page setup exhausted retry budget");
      setBridgeStateAttr("failed");
      bridge.lookUpGlasses();
      return;
    }
    const delay = PAGE_SETUP_BACKOFFS_MS[setupAttempts];
    clearSetupRetryTimer();
    setupRetryTimer = setTimeout(() => {
      setupRetryTimer = null;
      void doPageSetup();
    }, delay);
  }

  async function doPageSetup(): Promise<void> {
    if (terminal || setupInFlight || !bridge.hasBridge()) return;
    setupInFlight = true;
    pageLive = false;
    setupAttempts += 1;
    setBridgeStateAttr("connecting");

    const text = runtime.getCurrentDeviceText();
    const isFirstAttempt = setupAttempts === 1 && !pageEverSetUp;
    console.log(
      `[HoppyRoads][Controller] doPageSetup attempt=${setupAttempts} via=${isFirstAttempt ? "setupPage" : "rebuildPage"}`,
    );
    const result = isFirstAttempt
      ? await bridge.transport.setupPage(composeStartupPage(text))
      : await bridge.transport.rebuildPage(composeRebuildPage(text));
    setupInFlight = false;
    console.log(`[HoppyRoads][Controller] doPageSetup result=${result}`);

    if (terminal) return;

    if (result === "ok") {
      pageEverSetUp = true;
      firstPageReadyAtMs ??= Date.now();
      pageLive = true;
      setupAttempts = 0;
      clearSetupRetryTimer();
      setBridgeStateAttr("ready");
      runtime.markPageReady();
      console.log("[HoppyRoads][Controller] page ready");
      bridge.lookUpGlasses();
      return;
    }

    if (result === "permanent") {
      setBridgeStateAttr("failed");
      bridge.lookUpGlasses();
      return;
    }

    // 'retry'
    scheduleSetupRetry();
  }

  function resetSetupRetryBudget(): void {
    setupAttempts = 0;
    clearSetupRetryTimer();
  }

  function handleConnection(state: ConnectionState, reason = `status ${state}`): void {
    if (terminal) return;
    console.log(`[HoppyRoads][Controller] connection state: ${state}`);
    if (state === "connected") {
      if (overlayHoldsGame) {
        // The overlay's end sets the page up again and resumes.
        connectionLost = false;
        return;
      }
      if (pageLive && !connectionLost && !runtime.isPaused()) {
        // Nothing was lost (e.g. the first status after startup, or a repeat):
        // rebuilding would only freeze the display in the middle of the game.
        return;
      }
      connectionLost = false;
      if (pausedInBackground) {
        pausedInBackground = false;
        exitMayBeDismissal = false;
      }
      if (degradedActive) {
        degradedActive = false;
        bridge.transport.resetDegraded();
      }
      clearDegradedRecoveryTimer();
      degradedRecoveryAttempts = 0;
      resetSetupRetryBudget();
      setBridgeStateAttr("connecting");
      runtime.resetPageSetup();
      void doPageSetup();
      // Takes effect once the page is ready; the runtime stays paused until then.
      if (runtime.isPaused()) {
        runtime.resume(reason);
      }
      return;
    }

    if (state === "disconnected" || state === "failed") {
      connectionLost = true;
      pageLive = false;
      setBridgeStateAttr(state === "failed" ? "failed" : "disconnected");
      bridge.transport.discardInFlight();
      bridge.transport.dropQueue();
      clearSetupRetryTimer();
      clearDegradedRecoveryTimer();
      runtime.resetPageSetup();
      runtime.pause(reason);
      // This may have cancelled the first setup's retry; if so, it won't settle.
      if (!setupInFlight) bridge.lookUpGlasses();
      return;
    }

    if (state === "connecting") {
      // The link is being made anew, so the glasses may have lost the page.
      pageLive = false;
      setBridgeStateAttr("connecting");
      return;
    }

    // "unknown" — assume connected until told otherwise; no action.
  }

  function recoverConnection(reason: string): void {
    bridge.forgetConnectionState();
    handleConnection("connected", reason);
  }

  /**
   * Input from the player proves the glasses are back, whatever the last status
   * said, that a possible late "No" was one, and that no overlay is in the way any
   * more. It says nothing about any other pause. Returns true if it woke the game,
   * or if the game is waiting for its page, in which case it must not be played.
   */
  function wakeOnInput(): boolean {
    if (exitDialogPending) return false;
    if (overlayActive) {
      const heldGame = overlayHoldsGame;
      overlayActive = false;
      overlayHoldsGame = false;
      exitMayBeDismissal = true;
      if (heldGame) {
        overlayEndedByInputAtMs = Date.now();
        recoverConnection("input during an overlay");
        return true;
      }
    }
    if (runtime.isResumePending()) {
      // Page setup is under way, or it gave up and the player wants another go.
      if (!setupInFlight && setupRetryTimer === null) {
        recoverConnection("input after page setup gave up");
      }
      return true;
    }
    if (pausedInBackground ? !exitMayBeDismissal : !connectionLost) return false;
    recoverConnection(
      pausedInBackground ? "input after a possible late dismissal" : "input while disconnected",
    );
    return true;
  }

  /** Back in view: refresh the page and end every pause but the player's own. */
  function returnToGame(reason: string): void {
    if (connectionLost) {
      connectionLost = false;
      bridge.forgetConnectionState();
    }
    if (degradedActive) {
      degradedActive = false;
      bridge.transport.resetDegraded();
    }
    clearDegradedRecoveryTimer();
    degradedRecoveryAttempts = 0;
    if (!pageEverSetUp) {
      // First time foregrounding without an existing page — kick a setup.
      if (!setupInFlight && setupRetryTimer === null) {
        void doPageSetup();
      }
    } else {
      // Rebuild in the background so the current display stays live.
      // Do NOT call resetPageSetup() here if the game is running — that sets
      // isPageReady=false and freezes the display until rebuild completes. The SDK
      // fires FOREGROUND_ENTER after a genuine background AND when the exit dialog
      // appears; in both cases the existing container is still valid and a
      // background rebuild is the right response.
      resetSetupRetryBudget();
      void doPageSetup();
    }
    if (runtime.isPaused()) {
      // Wait for the setup above rather than run unseen while it is under way.
      runtime.resetPageSetup();
      runtime.resume(reason);
    }
  }

  /** FOREGROUND_ENTER while showing, with no exit dialog. */
  function handleOverlayShown(): void {
    // A second overlay before the first one's end: there may be two EXITs to come.
    if (overlayActive) exitMayBeDismissal = true;
    overlayActive = true;
    if (firstPageReadyAtMs === null || Date.now() - firstPageReadyAtMs < LAUNCH_FOREGROUND_MS) {
      returnToGame("foregroundEnter during launch");
      return;
    }
    // No rebuild now: the overlay covers the page, so its end does that.
    overlayHoldsGame = true;
    pageLive = false;
    runtime.pause("overlay appeared");
  }

  function handleOverlayGone(): void {
    overlayActive = false;
    overlayHoldsGame = false;
    returnToGame("overlay gone");
  }

  function isDuplicateForegroundEvent(name: LifecycleEventName): boolean {
    if (name !== "foregroundEnter" && name !== "foregroundExit") return false;
    const now = Date.now();
    if (name === lastForegroundEvent && now - lastForegroundEventAtMs < FOREGROUND_EVENT_DEDUPE_MS) {
      return true;
    }
    lastForegroundEvent = name;
    lastForegroundEventAtMs = now;
    return false;
  }

  function handleLifecycle(name: LifecycleEventName): void {
    if (terminal) return;
    if (isDuplicateForegroundEvent(name)) {
      console.log(`[HoppyRoads][Controller] lifecycle: ${name} dropped (dup)`);
      return;
    }
    console.log(`[HoppyRoads][Controller] lifecycle: ${name}`);
    switch (name) {
      case "foregroundExit": {
        if (exitDialogPending) {
          // This is the exit dialog being dismissed ("No"), NOT the app
          // backgrounding. The page was already rebuilt on the dialog's
          // FOREGROUND_ENTER. Do NOT pause — the game must keep running.
          console.log(
            "[HoppyRoads][Controller] foregroundExit during exit dialog — cancel, not pausing",
          );
          clearExitDialogPending();
          if (connectionLost) {
            // The player answered the dialog, so the glasses are there.
            recoverConnection("exit dialog dismissed");
          } else if (runtime.isPaused()) {
            runtime.resume("exit dialog dismissed");
          }
          return;
        }
        if (overlayActive || Date.now() - overlayEndedByInputAtMs < OVERLAY_EXIT_AFTER_INPUT_MS) {
          handleOverlayGone();
          return;
        }
        bridge.transport.discardInFlight();
        clearDegradedRecoveryTimer();
        pausedInBackground = true;
        runtime.pause(exitMayBeDismissal ? "background or late dismissal" : "background");
        bridge.transport.flushStats();
        return;
      }
      case "foregroundEnter": {
        if (!pausedInBackground && !exitDialogPending) {
          handleOverlayShown();
          return;
        }
        resetInputMapperState();
        pausedInBackground = false;
        exitMayBeDismissal = false;
        returnToGame(exitDialogPending ? "exit dialog shown" : "foregroundEnter");
        return;
      }
      case "abnormalExit": {
        console.warn("[HoppyRoads][Controller] abnormal exit — terminal cleanup");
        clearExitDialogPending();
        void terminalCleanup();
        return;
      }
      case "systemExit": {
        // User confirmed "Yes" on the exit dialog.
        clearExitDialogPending();
        void terminalCleanup();
        return;
      }
    }
  }

  function handleInput(event: EvenHubEvent): void {
    if (terminal) return;
    // Double-tap may arrive as sysEvent OR textEvent OR listEvent depending on
    // which container captured it (our text container has isEventCapture=1, so
    // input events usually come through textEvent). Check all three.
    const eventType =
      event.sysEvent?.eventType ??
      event.textEvent?.eventType ??
      event.listEvent?.eventType ??
      -1;
    if (eventType === DOUBLE_TAP_LIFECYCLE_TYPE) {
      const now = Date.now();
      const sinceLast = now - lastDoubleTapActionAtMs;
      if (sinceLast < DOUBLE_TAP_ACTION_DEDUPE_MS) {
        // Firmware duplicate of a double-tap we already acted on. Drop it so
        // one physical gesture can't restart (crashed) and then, now that the
        // restart flipped runState to "alive", re-fire as an exit.
        console.log(`[HoppyRoads][Controller] double-tap dropped (dup ${sinceLast}ms)`);
        return;
      }
      lastDoubleTapActionAtMs = now;
      if (wakeOnInput()) return;
      const gameState = runtime.getGameState();
      const runState = gameState.runState;
      const onHomeRow = gameState.playerY === gameState.height - 1;
      console.log(
        `[HoppyRoads][Controller] double-tap accepted runState=${runState} onHomeRow=${onHomeRow}`,
      );
      if (runState === "alive") {
        if (onHomeRow) {
          void requestExit();
        } else {
          // Off the home row (in traffic): a double-tap acts as two hops (one
          // per tap) rather than opening the exit dialog. Applied directly (not
          // via the mapper) so the mapper's separate, shorter dedupe window
          // can't drop them — the 600ms window above already collapses firmware
          // duplicates of the one physical double-tap.
          console.log("[HoppyRoads][Controller] double-tap → 2 hops (not on home row)");
          runtime.applyAction("move_up");
          runtime.applyAction("move_up");
        }
      } else {
        // crashed/paused → restart. Apply directly rather than via the mapper
        // so the mapper's separate (shorter) dedupe window can't drop it.
        runtime.applyAction("restart");
      }
      return;
    }
    const action = mapEvenHubEventToInput(event);
    if (!action) return;
    if (wakeOnInput()) return;
    runtime.applyAction(action);
  }

  function scheduleDegradedRecovery(): void {
    if (terminal) return;
    clearDegradedRecoveryTimer();
    const idx = Math.min(degradedRecoveryAttempts, DEGRADED_RECOVERY_BACKOFFS_MS.length - 1);
    const delay = DEGRADED_RECOVERY_BACKOFFS_MS[idx];
    degradedRecoveryAttempts += 1;
    console.log(
      `[HoppyRoads][Controller] degraded recovery scheduled in ${delay}ms (attempt ${degradedRecoveryAttempts})`,
    );
    degradedRecoveryTimer = setTimeout(() => {
      degradedRecoveryTimer = null;
      attemptDegradedRecovery();
    }, delay);
  }

  function attemptDegradedRecovery(): void {
    if (terminal || !degradedActive) return;
    console.log("[HoppyRoads][Controller] attempting degraded recovery — clearing degraded, resuming");
    degradedActive = false;
    bridge.transport.resetDegraded();
    setBridgeStateAttr("ready");
    // The page container is still valid (no disconnect — just a slow link), so
    // resume directly rather than forcing a rebuild that would pile more load
    // onto an already-strained link. If sends still time out, the transport
    // re-emits `degraded` and handleDegraded backs off further.
    // Not while an overlay covers the game; its end resumes.
    if (runtime.isPaused() && !overlayHoldsGame) runtime.resume("transport backoff over");
  }

  function handleDegraded(): void {
    if (terminal || degradedActive) return;
    degradedActive = true;
    console.warn(
      "[HoppyRoads][Controller] transport degraded (3 consecutive timeouts) — pausing runtime",
    );
    setBridgeStateAttr("degraded");
    bridge.transport.discardInFlight();
    bridge.transport.dropQueue();
    runtime.pause("transport degraded");
    // While disconnected there is no page to resume on; reconnecting clears this.
    if (!connectionLost) scheduleDegradedRecovery();
  }

  async function requestExit(): Promise<void> {
    if (terminal || exitInFlight) return;
    exitInFlight = true;
    // Arm the pending flag synchronously, before any await, so the dialog's
    // FOREGROUND_ENTER/EXIT events (which fire within ~100ms) are interpreted
    // as dialog lifecycle, not app background.
    exitDialogPending = true;
    exitMayBeDismissal = false;
    if (exitDialogTimer !== null) clearTimeout(exitDialogTimer);
    exitDialogTimer = setTimeout(() => {
      // Dialog not resolved yet (no No/Yes) — release so a later genuine
      // background can still pause.
      console.log("[HoppyRoads][Controller] exit dialog timed out — clearing pending");
      clearExitDialogPending();
      exitMayBeDismissal = true;
    }, EXIT_DIALOG_MAX_MS);
    pageLive = false; // the host clears the page when it shows the dialog
    console.log("[HoppyRoads][Controller] requestExit: calling shutdownPage(1)");
    try {
      // Shows the exit dialog. The host clears the page container as a side
      // effect, then fires FOREGROUND_ENTER (sys=4) → we rebuild it there.
      // "Yes" → SYSTEM_EXIT (sys=7) → terminalCleanup.
      // "No"  → FOREGROUND_EXIT (sys=5) → handled WITHOUT pausing.
      await bridge.transport.shutdownPage(1);
      console.log(
        `[HoppyRoads][Controller] requestExit: shutdownPage resolved (terminal=${terminal})`,
      );
    } finally {
      exitInFlight = false;
    }
  }

  async function terminalCleanup(): Promise<void> {
    if (terminal) return;
    terminal = true;
    clearSetupRetryTimer();
    clearExitDialogPending();
    exitMayBeDismissal = false;
    clearDegradedRecoveryTimer();
    unsubscribeTransportDegraded?.();
    unsubscribeTransportDegraded = null;
    runtime.pause("app exit");
    runtime.destroy();
    setBridgeStateAttr("idle");
    await bridge.shutdown();
  }

  function start(): void {
    if (started || terminal) return;
    started = true;
    setBridgeStateAttr("connecting");

    bridge.subscribe({
      onLifecycle: handleLifecycle,
      onInput: handleInput,
      onConnection: (state) => handleConnection(state),
    });

    unsubscribeTransportDegraded = bridge.transport.onDegraded(handleDegraded);

    // Kick the initial page setup. Connection state may be "unknown" at this
    // point — we assume connected per skill best practice; if a disconnected
    // status fires later, handleConnection will pause + tear down.
    if (bridge.hasBridge()) {
      void doPageSetup();
    } else {
      // Preview mode: no real bridge, mark page ready so the runtime renders
      // straight to the DOM preview.
      runtime.markPageReady();
      setBridgeStateAttr("ready");
    }
  }

  return {
    start,
    destroy: terminalCleanup,
    requestExit,
  };
}
