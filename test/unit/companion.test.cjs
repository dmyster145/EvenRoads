const test = require("node:test");
const assert = require("node:assert/strict");

const {
  LAUNCH_SOURCE_EVENT,
  SET_SPEED_EVENT,
  SPEED_EVENT,
  RESET_BEST_SCORE_EVENT,
} = require("../../.test-dist/companion/contracts.js");
const {
  createCompanionRuntimeStore,
  parseCompanionStatus,
  resetBestScore,
  requestSpeed,
} = require("../../.test-dist/companion/runtime.js");
const {
  SPEED_HINT,
  bestScoreCaption,
  buildBoardGlyphRows,
  buildControlRows,
  buildGuideCards,
  buildLaunchHint,
  buildLaunchSourceBanner,
  buildOverviewQuickStart,
  defaultTabForLaunchSource,
  formatScore,
} = require("../../.test-dist/companion/view-model.js");

function createMutationObserverHarness() {
  const observers = [];

  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.target = null;
      this.disconnected = false;
      observers.push(this);
    }

    observe(target) {
      this.target = target;
    }

    disconnect() {
      this.disconnected = true;
    }
  }

  return {
    FakeMutationObserver,
    flush() {
      for (const observer of observers) {
        if (!observer.disconnected) observer.callback([], observer);
      }
    },
    observers,
  };
}

function createCompanionHarness({ statusText = "", bestScore = "0", launchSource = null } = {}) {
  const listeners = new Map();
  const bodyAttributes = new Map();
  if (launchSource) bodyAttributes.set("data-launch-source", launchSource);
  const status = { textContent: statusText };
  const storage = new Map([["hoppyroads.bestScore", bestScore]]);

  const window = {
    localStorage: {
      getItem(key) {
        return storage.has(key) ? storage.get(key) : null;
      },
      setItem(key, value) {
        storage.set(key, String(value));
      },
      removeItem(key) {
        storage.delete(key);
      },
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    dispatchEvent(event) {
      const group = listeners.get(event.type);
      if (!group) return true;
      for (const handler of [...group]) handler(event);
      return true;
    },
  };

  const document = {
    body: {
      getAttribute(name) {
        return bodyAttributes.has(name) ? bodyAttributes.get(name) : null;
      },
      setAttribute(name, value) {
        bodyAttributes.set(name, String(value));
      },
    },
    getElementById(id) {
      if (id === "status") return status;
      return null;
    },
  };

  return {
    document,
    window,
    status,
    storage,
  };
}

test("parseCompanionStatus extracts score, best, run state, and crossed message", () => {
  const parsed = parseCompanionStatus("Score: 03  Best: 11  State: CRASHED!  Crossed! Level 4");
  assert.deepEqual(parsed, {
    score: 3,
    bestScore: 11,
    runState: "CRASHED!",
    crossedMessage: "Crossed! Level 4",
  });
});

test("companion runtime store falls back to persisted best score when status omits it", () => {
  const browser = createCompanionHarness({
    statusText: "Score: 02  State: ALIVE",
    bestScore: "17",
  });
  const mutations = createMutationObserverHarness();
  const store = createCompanionRuntimeStore({
    document: browser.document,
    window: browser.window,
    MutationObserver: mutations.FakeMutationObserver,
  });

  assert.equal(store.getSnapshot().score, 2);
  assert.equal(store.getSnapshot().bestScore, 17);
  assert.equal(store.getSnapshot().launchSource, null);
});

test("companion runtime store updates when status changes and launch source events arrive", () => {
  const browser = createCompanionHarness({
    statusText: "Score: 01  Best: 03  State: ALIVE",
  });
  const mutations = createMutationObserverHarness();
  const store = createCompanionRuntimeStore({
    document: browser.document,
    window: browser.window,
    MutationObserver: mutations.FakeMutationObserver,
  });
  const snapshots = [];
  const unsubscribe = store.subscribe(() => {
    snapshots.push(store.getSnapshot());
  });

  browser.status.textContent = "Score: 04  Best: 07  State: PAUSED";
  mutations.flush();
  browser.document.body.setAttribute("data-launch-source", "glassesMenu");
  browser.window.dispatchEvent(
    new CustomEvent(LAUNCH_SOURCE_EVENT, { detail: { launchSource: "glassesMenu" } }),
  );

  assert.equal(store.getSnapshot().score, 4);
  assert.equal(store.getSnapshot().bestScore, 7);
  assert.equal(store.getSnapshot().runState, "PAUSED");
  assert.equal(store.getSnapshot().launchSource, "glassesMenu");
  assert.equal(snapshots.length, 2);

  unsubscribe();
  store.destroy();
  assert.equal(mutations.observers[0].disconnected, true);
});

test("resetBestScore writes storage and dispatches the preserved browser event", () => {
  const dispatched = [];
  const window = {
    localStorage: {
      setItem(key, value) {
        dispatched.push(`${key}:${value}`);
      },
    },
    dispatchEvent(event) {
      dispatched.push(event.type);
      return true;
    },
  };

  assert.deepEqual(resetBestScore(window), {
    ok: true,
    message: "All three best scores reset. New game started.",
    variant: "info",
  });
  assert.deepEqual(dispatched, [
    "hoppyroads.bestScore.slow:0",
    "hoppyroads.bestScore:0",
    "hoppyroads.bestScore.fast:0",
    RESET_BEST_SCORE_EVENT,
  ]);
});

test("resetBestScore reports an error when storage access fails", () => {
  const window = {
    get localStorage() {
      throw new Error("blocked");
    },
    dispatchEvent() {
      return true;
    },
  };

  assert.deepEqual(resetBestScore(window), {
    ok: false,
    message: "Could not reset all three best scores on this device.",
    variant: "error",
  });
});

test("launch-source routing and companion content map to the new tabs", () => {
  assert.equal(defaultTabForLaunchSource("appMenu"), "overview");
  assert.equal(defaultTabForLaunchSource("glassesMenu"), "controls");
  assert.equal(formatScore(4), "04");

  assert.match(buildLaunchSourceBanner("appMenu").title, /Even App menu/i);
  assert.match(buildLaunchHint("glassesMenu"), /live legend/i);
  assert.match(buildOverviewQuickStart("glassesMenu")[0].title, /already running/i);
  assert.equal(buildControlRows().length, 4);
  assert.equal(buildBoardGlyphRows().some((row) => row.glyph.includes("▲")), true);
  assert.equal(buildGuideCards().some((card) => card.title === "Progression & Persistence"), true);
});

test("speed stays null until reported and the request never changes the snapshot", () => {
  const browser = createCompanionHarness({ bestScore: "12" });
  browser.storage.set("hoppyroads.bestScore.fast", "30");
  browser.storage.set("hoppyroads.bestScore.slow", "30");
  const store = createCompanionRuntimeStore(browser);
  const changes = [];
  store.subscribe(() => changes.push(store.getSnapshot().speed));
  assert.equal(store.getSnapshot().speed, null);
  let request;
  browser.window.addEventListener("hoppyroads:set-speed", (event) => { request = event.detail; });
  requestSpeed("fast", browser.window);
  assert.equal(SET_SPEED_EVENT, "hoppyroads:set-speed");
  assert.deepEqual(request, { speed: "fast" });
  assert.equal(store.getSnapshot().speed, null);
  browser.window.dispatchEvent(new CustomEvent(SPEED_EVENT, { detail: { speed: "fast" } }));
  assert.equal(store.getSnapshot().bestScore, 30);
  browser.window.dispatchEvent(new CustomEvent(SPEED_EVENT, { detail: { speed: "slow" } }));
  assert.deepEqual(changes, ["fast", "slow"]);
  store.destroy();

  browser.document.body.setAttribute("data-speed", "fast");
  const lateStore = createCompanionRuntimeStore(browser);
  assert.equal(lateStore.getSnapshot().speed, "fast");
  assert.equal(lateStore.getSnapshot().bestScore, 30);
  lateStore.destroy();
});

test("Overview and Guide describe the speed and score rules", () => {
  assert.equal(SPEED_HINT, "Changing the speed starts a new run. Each speed has its own best score.");
  assert.equal(bestScoreCaption("fast"), "Saved for Fast speed");
  assert.equal(bestScoreCaption("normal"), "Saved for Normal speed");
  assert.equal(bestScoreCaption("slow"), "Saved for Slow speed");
  assert.equal(bestScoreCaption(null), "Saved across sessions");
  const guide = buildGuideCards().find((card) => card.title === "Progression & Persistence");
  assert.deepEqual(guide.bullets, [
    "Each crossing raises the level and speeds up the road, up to what the glasses can show evenly.",
    "The chosen speed and each speed’s best score are kept between launches.",
    "Reset Scores clears all three best scores and starts a new run.",
  ]);
});
