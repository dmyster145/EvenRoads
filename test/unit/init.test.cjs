const test = require("node:test");
const assert = require("node:assert/strict");

const { OsEventTypeList } = require("@evenrealities/even_hub_sdk");
const { LAUNCH_SOURCE_EVENT, SPEED_EVENT, SET_SPEED_EVENT, RESET_BEST_SCORE_EVENT } = require("../../.test-dist/companion/contracts.js");
const { setPerfNowProvider, resetPerfLogState } = require("../../.test-dist/perf/log.js");
const { resetInputMapperState } = require("../../.test-dist/input/mapper.js");

function flushMicrotasks(rounds = 12) {
  let chain = Promise.resolve();
  for (let i = 0; i < rounds; i++) {
    chain = chain.then(() => Promise.resolve());
  }
  return chain;
}

function createBrowserHarness(initialStorage = {}) {
  const listeners = new Map();
  const app = { textContent: "" };
  const status = { textContent: "" };
  const bodyAttributes = new Map();
  const storageData = new Map(
    Object.entries({
      ...initialStorage,
    }),
  );
  const localStorage = {
    getItem(key) {
      return storageData.has(key) ? storageData.get(key) : null;
    },
    setItem(key, value) {
      storageData.set(key, String(value));
    },
    removeItem(key) {
      storageData.delete(key);
    },
  };

  const window = {
    localStorage,
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    dispatch(type, event) {
      const group = listeners.get(type);
      if (!group) return;
      for (const handler of [...group]) {
        handler(event);
      }
    },
  };
  window.dispatchEvent = (event) => {
    if (!event?.type) return true;
    window.dispatch(event.type, event);
    return true;
  };

  const body = {
    setAttribute(name, value) {
      bodyAttributes.set(name, String(value));
    },
    getAttribute(name) {
      return bodyAttributes.has(name) ? bodyAttributes.get(name) : null;
    },
  };

  const document = {
    body,
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(handler);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    getElementById(id) {
      if (id === "app") return app;
      if (id === "status") return status;
      return null;
    },
  };

  return {
    window,
    document,
    app,
    status,
    listeners,
    body,
  };
}

function playerXFromBottomRow(boardText) {
  const lines = boardText.split("\n");
  const bottomRow = lines[lines.length - 1] ?? "";
  const aliveX = bottomRow.indexOf("▲");
  const crashedX = bottomRow.indexOf("※");
  return aliveX >= 0 ? aliveX : crashedX;
}

function installTimerHarness() {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  let nextId = 0;
  const timers = new Map();
  const intervals = new Map();

  global.setTimeout = (callback, delay) => {
    const id = ++nextId;
    timers.set(id, { callback, delay });
    return id;
  };

  global.clearTimeout = (id) => {
    timers.delete(id);
  };

  global.setInterval = (callback, delay) => {
    const id = ++nextId;
    intervals.set(id, { callback, delay });
    return id;
  };

  global.clearInterval = (id) => {
    intervals.delete(id);
  };

  return {
    fireNextTimer() {
      const iterator = timers.entries().next();
      if (iterator.done) return false;
      const [id, { callback }] = iterator.value;
      timers.delete(id);
      callback();
      return true;
    },
    pendingTimers() {
      return timers.size;
    },
    pendingIntervals() {
      return intervals.size;
    },
    restore() {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
      global.setInterval = originalSetInterval;
      global.clearInterval = originalClearInterval;
      timers.clear();
      intervals.clear();
    },
  };
}

/**
 * Drop-in fake for the new RoadsBridge facade. Exposes `.transport` with the
 * timeout-wrapped surface used by the runtime + controller, plus the
 * `.subscribe()` callback bundle for lifecycle/input/connection.
 */
function makeFakeBridgeClass(config = {}) {
  const setupResults = [...(config.setupPageResults ?? ["ok"])];
  const rebuildResults = [...(config.rebuildPageResults ?? ["ok"])];
  const updateResults = [...(config.updateTextResults ?? [])];
  const instances = [];

  class FakeRoadsBridge {
    constructor() {
      this.initCalls = 0;
      this.setupPageCalls = [];
      this.rebuildPageCalls = [];
      this.updateTextCalls = [];
      this.shutdownCalls = 0;
      this.shutdownPageCalls = 0;
      this.subscriptions = null;
      this.launchSourceHandler = null;
      this.degradedListeners = new Set();

      this.transport = {
        setupPage: async (page) => {
          this.setupPageCalls.push(page);
          if (setupResults.length > 0) return setupResults.shift();
          return "ok";
        },
        rebuildPage: async (page) => {
          this.rebuildPageCalls.push(page);
          if (rebuildResults.length > 0) return rebuildResults.shift();
          return "ok";
        },
        updateText: async (containerID, containerName, content, priority) => {
          this.updateTextCalls.push({ containerID, containerName, content, priority });
          if (updateResults.length > 0) return updateResults.shift();
          return true;
        },
        shutdownPage: async () => {
          this.shutdownPageCalls += 1;
        },
        // Mirror SDK storage into the browser harness so tests that seed
        // localStorage observe the same values via the bridge.
        writeStorage: async (key, value) => {
          try {
            globalThis.window?.localStorage?.setItem(key, value);
          } catch {
            // ignore
          }
        },
        readStorage: async (key) => {
          try {
            return globalThis.window?.localStorage?.getItem(key) ?? null;
          } catch {
            return null;
          }
        },
        discardInFlight: () => {},
        dropQueue: () => {},
        resetDegraded: () => {},
        flushStats: () => {},
        onDegraded: (fn) => {
          this.degradedListeners.add(fn);
          return () => this.degradedListeners.delete(fn);
        },
        isBusy: () => false,
      };

      instances.push(this);
    }

    hasBridge() {
      return true;
    }

    async init() {
      this.initCalls += 1;
    }

    subscribe(subs) {
      this.subscriptions = subs;
    }

    getConnectionState() {
      return "unknown";
    }

    lookUpGlasses() {}

    subscribeLaunchSource(handler) {
      this.launchSourceHandler = handler;
      return () => {
        if (this.launchSourceHandler === handler) this.launchSourceHandler = null;
      };
    }

    emitInput(event) {
      this.subscriptions?.onInput?.(event);
    }

    emitLifecycle(name) {
      this.subscriptions?.onLifecycle?.(name);
    }

    emitConnection(state) {
      this.subscriptions?.onConnection?.(state, null);
    }

    emitLaunchSource(source) {
      this.launchSourceHandler?.(source);
    }

    async shutdown() {
      this.shutdownCalls += 1;
    }
  }

  FakeRoadsBridge.instances = instances;
  return FakeRoadsBridge;
}

function loadInitWithBridgeClass(BridgeClass) {
  const bridgePath = require.resolve("../../.test-dist/evenhub/bridge.js");
  const initPath = require.resolve("../../.test-dist/app/init.js");
  const controllerPath = require.resolve("../../.test-dist/app/lifecycle-controller.js");
  const bridgeModule = require(bridgePath);
  const originalBridgeClass = bridgeModule.RoadsBridge;

  // Force reload so the swapped class wins.
  delete require.cache[initPath];
  delete require.cache[controllerPath];
  bridgeModule.RoadsBridge = BridgeClass;
  const { initApp } = require(initPath);

  return {
    initApp,
    restore() {
      delete require.cache[initPath];
      delete require.cache[controllerPath];
      bridgeModule.RoadsBridge = originalBridgeClass;
    },
  };
}

function withPerfClock(run) {
  let now = 1000;
  setPerfNowProvider(() => now);
  resetPerfLogState();
  resetInputMapperState();

  const clock = {
    advance(ms) {
      now += ms;
    },
  };

  return Promise.resolve()
    .then(() => run(clock))
    .finally(() => {
      setPerfNowProvider(null);
      resetPerfLogState();
      resetInputMapperState();
    });
}

test("initApp wires startup render, SDK input, and pagehide cleanup", async () => {
  await withPerfClock(async () => {
    const browser = createBrowserHarness();
    const timerHarness = installTimerHarness();
    const originalWindow = global.window;
    const originalDocument = global.document;
    global.window = browser.window;
    global.document = browser.document;

    const FakeBridge = makeFakeBridgeClass();
    const { initApp, restore } = loadInitWithBridgeClass(FakeBridge);

    try {
      await initApp();
      await flushMicrotasks();

      const bridge = FakeBridge.instances[0];
      assert.ok(bridge, "expected bridge instance");
      assert.equal(bridge.initCalls, 1);
      assert.equal(bridge.setupPageCalls.length >= 1, true, "expected startup page setup");
      assert.match(browser.app.textContent, /Score:/);
      assert.match(browser.status.textContent, /State:/);
      assert.equal(bridge.updateTextCalls.length >= 1, true, "expected at least one device text enqueue");
      assert.ok(bridge.subscriptions, "expected lifecycle subscriptions");
      assert.equal(typeof bridge.subscriptions.onInput, "function");

      const updateCountBeforeInput = bridge.updateTextCalls.length;
      let preventDefaultCalls = 0;
      browser.window.dispatch("keydown", {
        key: "p",
        repeat: false,
        preventDefault() {
          preventDefaultCalls += 1;
        },
      });
      await flushMicrotasks();

      assert.equal(bridge.updateTextCalls.length > updateCountBeforeInput, true, "input should enqueue render");
      const latestUpdate = bridge.updateTextCalls[bridge.updateTextCalls.length - 1];
      assert.equal(latestUpdate.priority, "input");
      assert.match(browser.status.textContent, /PAUSED/);
      assert.equal(preventDefaultCalls, 1);

      // Space on a focused button presses the button; anywhere else it is the pause key.
      const space = (target) =>
        browser.window.dispatch("keydown", {
          key: " ",
          repeat: false,
          target,
          preventDefault() {
            preventDefaultCalls += 1;
          },
        });
      space({ closest: (selector) => (selector === "button" ? {} : null) });
      await flushMicrotasks();
      assert.match(browser.status.textContent, /PAUSED/);
      assert.equal(preventDefaultCalls, 1);
      space({ closest: () => null });
      await flushMicrotasks();
      assert.doesNotMatch(browser.status.textContent, /PAUSED/);
      assert.equal(preventDefaultCalls, 2);

      // pagehide replaces beforeunload as the iOS-safe lifecycle hook.
      assert.equal(browser.listeners.get("pagehide")?.size ?? 0, 1);

      bridge.emitLifecycle("abnormalExit");
      await flushMicrotasks();
    } finally {
      restore();
      timerHarness.restore();
      global.window = originalWindow;
      global.document = originalDocument;
    }
  });
});

test("initApp connects theme storage after score reads without waiting for the theme", async (t) => {
  const browser = createBrowserHarness();
  const originalWindow = global.window;
  const originalDocument = global.document;
  global.window = browser.window;
  global.document = browser.document;
  const reads = [];
  const writes = [];
  let finishRead;
  let finishWrite;
  const themeRead = new Promise((resolve) => { finishRead = resolve; });
  const themeWrite = new Promise((resolve) => { finishWrite = resolve; });
  class ThemeBridge extends makeFakeBridgeClass() {
    constructor() {
      super();
      const { readStorage } = this.transport;
      this.transport.readStorage = (key) => {
        reads.push(key);
        return key === "hoppyroads-theme" ? themeRead : readStorage(key);
      };
      this.transport.writeStorage = async (key, value) => {
        writes.push([key, value]);
        if (key === "hoppyroads-theme") await themeWrite;
      };
    }
  }
  const { initApp, restore } = loadInitWithBridgeClass(ThemeBridge);
  t.after(async () => {
    finishRead(null);
    finishWrite();
    ThemeBridge.instances[0]?.emitLifecycle("abnormalExit");
    await flushMicrotasks();
    restore();
    global.window = originalWindow;
    global.document = originalDocument;
  });

  let sdk;
  let loading;
  await initApp((bridgeStorage) => {
    sdk = bridgeStorage;
    loading = sdk.get("hoppyroads-theme");
  });
  await flushMicrotasks();
  assert.deepEqual(reads, [
    "hoppyroads.speed", "hoppyroads.bestScore.slow", "hoppyroads.bestScore",
    "hoppyroads.bestScore.fast", "hoppyroads-theme",
  ]);
  const bridge = ThemeBridge.instances[0];
  assert.equal(bridge.setupPageCalls.length, 1);
  assert.ok(bridge.updateTextCalls.length > 0);
  finishRead("dark");
  assert.equal(await loading, "dark");

  const saving = sdk.set("hoppyroads-theme", "light");
  browser.window.dispatchEvent(new CustomEvent(SET_SPEED_EVENT, { detail: { speed: "fast" } }));
  await flushMicrotasks();
  assert.deepEqual(writes, [["hoppyroads-theme", "light"]]);
  finishWrite();
  await saving;
  await flushMicrotasks();
  assert.deepEqual(writes, [["hoppyroads-theme", "light"], ["hoppyroads.speed", "fast"]]);
});

test("initApp retries failed page setup with exponential backoff", async () => {
  await withPerfClock(async () => {
    const browser = createBrowserHarness();
    const timerHarness = installTimerHarness();
    const originalWindow = global.window;
    const originalDocument = global.document;
    global.window = browser.window;
    global.document = browser.document;

    const FakeBridge = makeFakeBridgeClass({
      setupPageResults: ["retry"],
      rebuildPageResults: ["ok"],
    });
    const { initApp, restore } = loadInitWithBridgeClass(FakeBridge);

    try {
      await initApp();
      await flushMicrotasks();

      const bridge = FakeBridge.instances[0];
      assert.equal(bridge.setupPageCalls.length, 1, "first setup attempt runs immediately");
      assert.equal(bridge.rebuildPageCalls.length, 0, "rebuild only on attempt 2+");
      assert.equal(timerHarness.pendingTimers() >= 1, true, "expected a retry timer pending");

      // Fire the retry timer manually so we don't have to wait 500ms real time.
      timerHarness.fireNextTimer();
      await flushMicrotasks();

      assert.equal(
        bridge.rebuildPageCalls.length,
        1,
        "second attempt uses rebuildPage (createStartUp is one-shot)",
      );
      assert.equal(bridge.updateTextCalls.length >= 1, true, "should enqueue text once setup succeeds");

      bridge.emitLifecycle("abnormalExit");
      await flushMicrotasks();
    } finally {
      restore();
      timerHarness.restore();
      global.window = originalWindow;
      global.document = originalDocument;
    }
  });
});

test("reset best score event clears score/best and restarts at a new home column", async () => {
  await withPerfClock(async () => {
    const browser = createBrowserHarness({ "hoppyroads.bestScore": "42" });
    const timerHarness = installTimerHarness();
    const originalWindow = global.window;
    const originalDocument = global.document;
    const originalDateNow = Date.now;
    Date.now = () => 1000;
    global.window = browser.window;
    global.document = browser.document;

    const FakeBridge = makeFakeBridgeClass();
    const { initApp, restore } = loadInitWithBridgeClass(FakeBridge);

    try {
      await initApp();
      await flushMicrotasks();

      assert.match(browser.status.textContent, /Best:\s*42/i);
      const beforeResetX = playerXFromBottomRow(browser.app.textContent);
      assert.equal(beforeResetX >= 0, true, "expected player glyph before reset");

      browser.window.dispatch("hoppyroads:reset-best-score", {});
      await flushMicrotasks();

      assert.match(browser.status.textContent, /Score:\s*00/i);
      assert.match(browser.status.textContent, /Best:\s*00/i);
      const afterResetX = playerXFromBottomRow(browser.app.textContent);
      assert.equal(afterResetX >= 0, true, "expected player glyph after reset");
      assert.notEqual(afterResetX, beforeResetX, "expected new run to spawn at a different home column");

      const bridge = FakeBridge.instances[0];
      bridge.emitLifecycle("abnormalExit");
      await flushMicrotasks();
    } finally {
      restore();
      timerHarness.restore();
      Date.now = originalDateNow;
      global.window = originalWindow;
      global.document = originalDocument;
    }
  });
});

test("right movement stops at the last board column", async () => {
  await withPerfClock(async () => {
    const browser = createBrowserHarness();
    const timerHarness = installTimerHarness();
    const originalWindow = global.window;
    const originalDocument = global.document;
    global.window = browser.window;
    global.document = browser.document;

    const FakeBridge = makeFakeBridgeClass();
    const { initApp, restore } = loadInitWithBridgeClass(FakeBridge);

    try {
      await initApp();
      await flushMicrotasks();

      for (let i = 0; i < 64; i++) {
        browser.window.dispatch("keydown", {
          key: "ArrowRight",
          repeat: false,
          preventDefault() {},
        });
      }
      await flushMicrotasks();

      const lines = browser.app.textContent.split("\n");
      const bottomRow = lines[lines.length - 1] ?? "";
      const playerX = playerXFromBottomRow(browser.app.textContent);
      assert.equal(playerX >= 0, true, "expected visible player glyph");
      assert.equal(playerX, bottomRow.length - 1, "expected player stopped at last column");

      const bridge = FakeBridge.instances[0];
      bridge.emitLifecycle("abnormalExit");
      await flushMicrotasks();
    } finally {
      restore();
      timerHarness.restore();
      global.window = originalWindow;
      global.document = originalDocument;
    }
  });
});

test("initApp surfaces app-menu launch source in the help shell", async () => {
  await withPerfClock(async () => {
    const browser = createBrowserHarness();
    const timerHarness = installTimerHarness();
    const launchEvents = [];
    const originalWindow = global.window;
    const originalDocument = global.document;
    global.window = browser.window;
    global.document = browser.document;

    const FakeBridge = makeFakeBridgeClass();
    const { initApp, restore } = loadInitWithBridgeClass(FakeBridge);

    try {
      browser.window.addEventListener(LAUNCH_SOURCE_EVENT, (event) => {
        launchEvents.push(event.detail?.launchSource ?? null);
      });
      await initApp();
      await flushMicrotasks();

      const bridge = FakeBridge.instances[0];
      bridge.emitLaunchSource("appMenu");
      await flushMicrotasks();

      assert.equal(browser.body.getAttribute("data-launch-source"), "appMenu");
      assert.deepEqual(launchEvents, ["appMenu"]);

      bridge.emitLifecycle("abnormalExit");
      await flushMicrotasks();
    } finally {
      restore();
      timerHarness.restore();
      global.window = originalWindow;
      global.document = originalDocument;
    }
  });
});

test("initApp surfaces glasses-menu launch source in the help shell", async () => {
  await withPerfClock(async () => {
    const browser = createBrowserHarness();
    const timerHarness = installTimerHarness();
    const launchEvents = [];
    const originalWindow = global.window;
    const originalDocument = global.document;
    global.window = browser.window;
    global.document = browser.document;

    const FakeBridge = makeFakeBridgeClass();
    const { initApp, restore } = loadInitWithBridgeClass(FakeBridge);

    try {
      browser.window.addEventListener(LAUNCH_SOURCE_EVENT, (event) => {
        launchEvents.push(event.detail?.launchSource ?? null);
      });
      await initApp();
      await flushMicrotasks();

      const bridge = FakeBridge.instances[0];
      bridge.emitLaunchSource("glassesMenu");
      await flushMicrotasks();

      assert.equal(browser.body.getAttribute("data-launch-source"), "glassesMenu");
      assert.deepEqual(launchEvents, ["glassesMenu"]);

      bridge.emitLifecycle("abnormalExit");
      await flushMicrotasks();
    } finally {
      restore();
      timerHarness.restore();
      global.window = originalWindow;
      global.document = originalDocument;
    }
  });
});

test("FOREGROUND_EXIT pauses runtime; FOREGROUND_ENTER resumes", async () => {
  await withPerfClock(async () => {
    const browser = createBrowserHarness();
    const timerHarness = installTimerHarness();
    const originalWindow = global.window;
    const originalDocument = global.document;
    global.window = browser.window;
    global.document = browser.document;

    const FakeBridge = makeFakeBridgeClass();
    const { initApp, restore } = loadInitWithBridgeClass(FakeBridge);

    try {
      await initApp();
      await flushMicrotasks();

      const bridge = FakeBridge.instances[0];
      const updateCountBeforePause = bridge.updateTextCalls.length;
      bridge.emitLifecycle("foregroundExit");
      await flushMicrotasks();

      const updateCountAfterPause = bridge.updateTextCalls.length;
      // While paused, any tick-driven updates are suppressed. Pressing input
      // keys also no-ops because runtime.applyAction short-circuits on pause.
      browser.window.dispatch("keydown", {
        key: "ArrowLeft",
        repeat: false,
        preventDefault() {},
      });
      await flushMicrotasks();
      assert.equal(
        bridge.updateTextCalls.length,
        updateCountAfterPause,
        "input should not enqueue updates while paused",
      );

      bridge.emitLifecycle("foregroundEnter");
      await flushMicrotasks();

      browser.window.dispatch("keydown", {
        key: "ArrowRight",
        repeat: false,
        preventDefault() {},
      });
      await flushMicrotasks();
      assert.equal(
        bridge.updateTextCalls.length > updateCountAfterPause,
        true,
        "input should enqueue again after resume",
      );

      // FG_EXIT recorded a startup-render request when we resumed.
      assert.equal(
        bridge.updateTextCalls.length > updateCountBeforePause,
        true,
        "expected fresh render after resume",
      );

      bridge.emitLifecycle("abnormalExit");
      await flushMicrotasks();
    } finally {
      restore();
      timerHarness.restore();
      global.window = originalWindow;
      global.document = originalDocument;
    }
  });
});

function runtimeTest(name, run) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1000 });
    setPerfNowProvider(() => Date.now());
    resetPerfLogState();
    const browser = createBrowserHarness({
      "hoppyroads.speed": "normal",
      "hoppyroads.bestScore": "12",
      "hoppyroads.bestScore.slow": "8",
      "hoppyroads.bestScore.fast": "30",
    });
    const originalWindow = global.window;
    const originalDocument = global.document;
    global.window = browser.window;
    global.document = browser.document;
    const FakeBridge = makeFakeBridgeClass();
    const bridge = new FakeBridge();
    const { createRuntime } = require("../../.test-dist/app/runtime.js");
    const runtime = createRuntime({ bridge });
    const reads = [];
    const writes = [];
    const reports = [];
    const { readStorage, writeStorage } = bridge.transport;
    bridge.transport.readStorage = async (key) => {
      reads.push(key);
      return readStorage(key);
    };
    bridge.transport.writeStorage = async (key, value) => {
      writes.push([key, value]);
      return writeStorage(key, value);
    };
    browser.window.addEventListener(SPEED_EVENT, (event) => {
      reports.push([event.detail.speed, browser.status.textContent]);
    });
    const choose = (speed) => browser.window.dispatchEvent(new CustomEvent(SET_SPEED_EVENT, { detail: { speed } }));
    const reset = () => browser.window.dispatchEvent(new Event(RESET_BEST_SCORE_EVENT));
    const cross = () => {
      const state = runtime.getGameState();
      state.playerX = 7;
      state.playerY = 1;
      runtime.applyAction("move_up");
      assert.equal(runtime.getGameState().score, 1);
    };
    try {
      runtime.markPageReady();
      await run({ t, browser, bridge, runtime, reads, writes, reports, choose, reset, cross });
    } finally {
      runtime.destroy();
      global.window = originalWindow;
      global.document = originalDocument;
      setPerfNowProvider(null);
      resetPerfLogState();
    }
  });
}

runtimeTest("startup reads speed and all scores in order before starting the run", async ({
  browser, runtime, reads, reports, bridge, t,
}) => {
  browser.window.localStorage.setItem("hoppyroads.speed", "slow");
  const starting = runtime.start();
  assert.deepEqual(reads, ["hoppyroads.speed"]);
  assert.equal(runtime.getRunState(), "stopped");
  assert.equal(bridge.updateTextCalls.length, 0);
  assert.equal(browser.body.getAttribute("data-speed"), null);
  await starting;
  assert.deepEqual(reads, [
    "hoppyroads.speed", "hoppyroads.bestScore.slow", "hoppyroads.bestScore", "hoppyroads.bestScore.fast",
  ]);
  assert.equal(browser.body.getAttribute("data-speed"), "slow");
  assert.equal(reports.length, 1);
  assert.match(reports[0][1], /Best: 08/);
  assert.match(bridge.updateTextCalls[0].content, /Best: 08/);
  t.mock.timers.tick(229);
  assert.equal(runtime.getGameState().tickCount, 0);
  t.mock.timers.tick(1);
  assert.equal(runtime.getGameState().tickCount, 1);
});

runtimeTest("a choice during loading wins over the stored speed", async ({
  runtime, browser, bridge, reports, choose, writes,
}) => {
  const read = bridge.transport.readStorage;
  let finish;
  bridge.transport.readStorage = (key) => key === "hoppyroads.speed"
    ? new Promise((resolve) => { finish = resolve; })
    : read(key);
  const starting = runtime.start();
  choose("fast");
  assert.equal(browser.body.getAttribute("data-speed"), "fast");
  assert.equal(reports[0][0], "fast");
  assert.equal(bridge.updateTextCalls.length, 0);
  finish("slow");
  await starting;
  assert.equal(reports.at(-1)[0], "fast");
  assert.match(reports.at(-1)[1], /Best: 30/);
  assert.equal(runtime.getGameState().bestScore, 30);
  assert.deepEqual(writes, [["hoppyroads.speed", "fast"]]);
});

runtimeTest("changing speed restarts once and preserves Fast 30 through a crossing", async ({
  runtime, reads, writes, reports, choose, cross, browser,
}) => {
  await runtime.start();
  const seed = runtime.getGameState().seed;
  cross();
  choose("fast");
  assert.equal(runtime.getGameState().seed, seed + 1);
  assert.equal(runtime.getGameState().score, 0);
  assert.equal(runtime.getGameState().bestScore, 30);
  assert.match(browser.status.textContent, /Best: 30/);
  cross();
  const crossed = runtime.getGameState();
  choose("fast");
  assert.equal(runtime.getGameState(), crossed);
  assert.equal(crossed.bestScore, 30);
  assert.equal(reports.length, 2);
  choose("slow");
  assert.equal(runtime.getGameState().bestScore, 8);
  choose("normal");
  assert.equal(runtime.getGameState().bestScore, 12);
  await flushMicrotasks();
  assert.equal(reads.length, 4);
  assert.deepEqual(writes, [
    ["hoppyroads.speed", "fast"], ["hoppyroads.speed", "slow"], ["hoppyroads.speed", "normal"],
  ]);
  assert.equal(browser.window.localStorage.getItem("hoppyroads.bestScore.fast"), "30");
});

runtimeTest("speed changes after a crash and while paused update the preview first", async ({
  runtime, browser, bridge, reports, choose, reset, t,
}) => {
  await runtime.start();
  runtime.getGameState().runState = "crashed!";
  runtime.applyAction("move_up");
  choose("slow");
  assert.equal(runtime.getGameState().runState, "alive");
  runtime.pause("overlay appeared");
  const before = bridge.updateTextCalls.length;
  choose("fast");
  assert.equal(runtime.isPaused(), true);
  assert.match(browser.status.textContent, /Best: 30/);
  assert.match(reports.at(-1)[1], /Best: 30/);
  reset();
  assert.match(reports.at(-1)[1], /Best: 00/);
  t.mock.timers.tick(2000);
  assert.equal(runtime.isPaused(), true);
  assert.equal(runtime.getGameState().tickCount, 0);
  assert.equal(bridge.updateTextCalls.length, before);
  await flushMicrotasks();
});

runtimeTest("a reset during loading discards all three stored scores", async ({
  runtime, bridge, choose, reset, writes,
}) => {
  const read = bridge.transport.readStorage;
  let finish;
  bridge.transport.readStorage = (key) => key === "hoppyroads.bestScore.fast"
    ? new Promise((resolve) => { finish = resolve; })
    : read(key);
  const starting = runtime.start();
  await flushMicrotasks();
  reset();
  finish("30");
  await starting;
  await flushMicrotasks();
  assert.deepEqual(writes, [
    ["hoppyroads.bestScore.slow", "0"], ["hoppyroads.bestScore", "0"], ["hoppyroads.bestScore.fast", "0"],
  ]);
  for (const speed of ["normal", "slow", "fast"]) {
    choose(speed);
    assert.equal(runtime.getGameState().bestScore, 0);
  }
  await flushMicrotasks();
});

runtimeTest("score, speed and reset writes run one at a time in order", async ({
  runtime, bridge, browser, choose, reset, cross, writes,
}) => {
  browser.window.localStorage.setItem("hoppyroads.bestScore", "0");
  await runtime.start();
  const write = bridge.transport.writeStorage;
  let finish;
  bridge.transport.writeStorage = async (key, value) => {
    if (!finish) await new Promise((resolve) => { finish = resolve; });
    await write(key, value);
  };
  cross();
  choose("fast");
  reset();
  await flushMicrotasks();
  assert.deepEqual(writes, []);
  finish();
  await flushMicrotasks(30);
  assert.deepEqual(writes, [
    ["hoppyroads.bestScore", "1"], ["hoppyroads.speed", "fast"],
    ["hoppyroads.bestScore.slow", "0"], ["hoppyroads.bestScore", "0"], ["hoppyroads.bestScore.fast", "0"],
  ]);
  assert.equal(runtime.getGameState().bestScore, 0);
  choose("normal");
  assert.equal(runtime.getGameState().bestScore, 0);
  await flushMicrotasks();
  cross();
  await flushMicrotasks();
  assert.deepEqual(writes.at(-1), ["hoppyroads.bestScore", "1"]);
});

runtimeTest("input after a due tick preserves the next deadline", async ({ runtime, t }) => {
  await runtime.start();
  t.mock.timers.setTime(1200);
  runtime.applyAction("move_right");
  assert.equal(runtime.getGameState().tickCount, 1);
  t.mock.timers.tick(139);
  assert.equal(runtime.getGameState().tickCount, 1);
  t.mock.timers.tick(1);
  assert.equal(runtime.getGameState().tickCount, 2);
});
