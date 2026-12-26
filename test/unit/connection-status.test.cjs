/**
 * Device-status tests on the real bridge facade, lifecycle source, controller,
 * runtime and transport. Only the SDK bridge is fake, and everything it reports
 * goes through the SDK's own parsers, so left-out fields arrive filled with
 * defaults exactly as they do on the phone.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { DeviceInfo, DeviceStatus, evenHubEventFromJson } = require("@evenrealities/even_hub_sdk");
const { RoadsBridge } = require("../../.test-dist/evenhub/bridge.js");
const { createLifecycleController } = require("../../.test-dist/app/lifecycle-controller.js");
const { createRuntime } = require("../../.test-dist/app/runtime.js");
const { initDebugConsole } = require("../../.test-dist/debug/console.js");
const { resetInputMapperState } = require("../../.test-dist/input/mapper.js");
const { isPerfDomConsoleEnabled, setPerfNowProvider, resetPerfLogState } = require("../../.test-dist/perf/log.js");

const GLASSES_SN = "G2-GLASSES-01";
const RING_SN = "R1-RING-01";
const never = () => new Promise(() => {});

const CLICK = { type: "textEvent", jsonData: { containerID: 1 } }; // eventType 0 is stripped
const SCROLL = { type: "textEvent", jsonData: { containerID: 1, eventType: 1 } };
const DOUBLE_CLICK = { type: "textEvent", jsonData: { containerID: 1, eventType: 3 } };
const IMU = { type: "sysEvent", jsonData: { eventType: 8, imuData: { x: 1, y: 0, z: 0 } } };
const FOREGROUND_ENTER = { type: "sysEvent", jsonData: { eventType: 4 } };
const FOREGROUND_EXIT = { type: "sysEvent", jsonData: { eventType: 5 } };

async function flush(rounds = 60) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function createFakeSdk(getDeviceInfo) {
  const calls = { setup: 0, rebuild: 0, text: 0, shutdown: [] };
  const statusListeners = new Set();
  const eventListeners = new Set();
  const fake = {
    calls,
    hangText: false,
    answerSetup: async () => 0,
    answerRebuild: async () => true,
    getDeviceInfo,
    onDeviceStatusChanged(fn) {
      statusListeners.add(fn);
      return () => statusListeners.delete(fn);
    },
    onEvenHubEvent(fn) {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    async createStartUpPageContainer() {
      calls.setup += 1;
      return fake.answerSetup();
    },
    async rebuildPageContainer() {
      calls.rebuild += 1;
      return fake.answerRebuild();
    },
    async textContainerUpgrade() {
      calls.text += 1;
      if (fake.hangText) await never();
      return true;
    },
    async shutDownPageContainer(mode) {
      calls.shutdown.push(mode);
      return true;
    },
    async setLocalStorage() {
      return true;
    },
    async getLocalStorage() {
      return "";
    },
    emitStatus(json) {
      for (const fn of [...statusListeners]) fn(DeviceStatus.fromJson(json));
    },
    emitEvent(json) {
      for (const fn of [...eventListeners]) fn(evenHubEventFromJson(json));
    },
  };
  return fake;
}

function glassesInfo(model = "g2", sn = GLASSES_SN) {
  return async () => DeviceInfo.fromJson({ model, sn, status: { sn, connectType: "connected" } });
}

function scenario(name, getDeviceInfo, run) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
    for (const level of ["log", "warn", "error"]) t.mock.method(console, level, () => {});
    setPerfNowProvider(() => Date.now());
    resetPerfLogState();
    resetInputMapperState();

    const sdk = createFakeSdk(getDeviceInfo);
    const bridge = new RoadsBridge();
    // What init() does once the SDK handle has arrived.
    bridge.sdk = sdk;
    bridge.transport.setBridge(sdk);
    const runtime = createRuntime({ bridge, glyphProfile: "device" });
    const controller = createLifecycleController({ bridge, runtime });

    const game = {
      sdk,
      runtime,
      transport: bridge.transport,
      async start() {
        controller.start();
        await runtime.start();
        await flush();
      },
      async status(sn, connectType) {
        sdk.emitStatus({ sn, connectType });
        await flush();
      },
      async event(json) {
        sdk.emitEvent(json);
        await flush();
      },
      /** A tap far enough from the previous one not to be dropped as its duplicate. */
      async tap() {
        await game.wait(150);
        await game.event(CLICK);
      },
      async wait(ms) {
        for (let left = ms; left > 0; left -= 50) {
          t.mock.timers.tick(Math.min(50, left));
          await flush(20);
        }
      },
      async assertRunning(message) {
        const ticksBefore = runtime.getGameState().tickCount;
        const textBefore = sdk.calls.text;
        await game.wait(3000);
        assert.equal(runtime.getRunState(), "running", message);
        assert.ok(runtime.getGameState().tickCount > ticksBefore, `${message}: traffic moves`);
        assert.ok(sdk.calls.text > textBefore, `${message}: frames reach the glasses`);
      },
      async assertPaused(message) {
        const ticksBefore = runtime.getGameState().tickCount;
        await game.wait(3000);
        assert.equal(runtime.getRunState(), "paused", message);
        assert.equal(runtime.getGameState().tickCount, ticksBefore, `${message}: traffic stands`);
      },
      lastInput: () => runtime.getGameState().lastInputName,
    };

    try {
      await run(game);
    } finally {
      await controller.destroy();
      setPerfNowProvider(null);
      resetPerfLogState();
      resetInputMapperState();
    }
  });
}

scenario("a ring disconnect does not pause the game", glassesInfo(), async (game) => {
  await game.start();
  await game.status(RING_SN, "disconnected");
  await game.assertRunning("after the ring disconnected");
  await game.status(RING_SN, "connectionFailed");
  await game.assertRunning("after the ring failed to connect");
});

scenario("ring statuses neither end nor hide a glasses disconnect", glassesInfo(), async (game) => {
  await game.start();
  await game.status(RING_SN, "disconnected");
  await game.status(GLASSES_SN, "disconnected");
  await game.assertPaused("after the glasses disconnected");
  await game.status(RING_SN, "connected");
  await game.assertPaused("a ring connecting is no news about the glasses");
});

scenario("a ring disconnect that beats the serial lookup is withdrawn", never, async (game) => {
  let answer;
  game.sdk.getDeviceInfo = () => new Promise((resolve) => (answer = resolve));
  await game.start();
  await game.status(RING_SN, "disconnected");
  assert.equal(game.runtime.getRunState(), "paused", "whose status it is is not known yet");
  answer(await glassesInfo()());
  await flush();
  await game.assertRunning("once the serial shows it was not the glasses");
});

scenario("a glasses disconnect that beats the serial lookup stands", never, async (game) => {
  let answer;
  game.sdk.getDeviceInfo = () => new Promise((resolve) => (answer = resolve));
  await game.start();
  await game.status(GLASSES_SN, "disconnected");
  await game.status(RING_SN, "disconnected");
  answer(await glassesInfo()());
  await flush();
  await game.assertPaused("the glasses are gone");
  await game.status(GLASSES_SN, "connected");
  await game.assertRunning("after the glasses reconnected");
});

scenario("a glasses disconnect pauses and connected resumes", glassesInfo(), async (game) => {
  await game.start();
  await game.assertRunning("at the start");
  await game.status(GLASSES_SN, "disconnected");
  await game.assertPaused("after the glasses disconnected");
  await game.status(GLASSES_SN, "connecting");
  await game.assertPaused("while connecting");
  await game.status(GLASSES_SN, "connected");
  assert.equal(game.sdk.calls.rebuild, 1, "the page is set up again");
  await game.assertRunning("after the glasses reconnected");
});

scenario("a tap wakes a game paused by a disconnect and is not a hop", glassesInfo(), async (game) => {
  await game.start();
  const before = game.lastInput();
  await game.status(GLASSES_SN, "disconnected");
  await game.event(IMU);
  await game.assertPaused("motion data is not the player");

  await game.tap();
  await game.wait(80);
  await game.event(CLICK); // firmware duplicate of the same tap
  assert.equal(game.sdk.calls.rebuild, 1, "the page is set up again");
  await game.assertRunning("after the tap");
  assert.equal(game.lastInput(), before, "neither the tap nor its duplicate reached the game");

  // A second real disconnect without a "connected" in between still pauses.
  await game.status(GLASSES_SN, "disconnected");
  await game.assertPaused("after the second disconnect");
  await game.event(SCROLL);
  await game.assertRunning("after the scroll");
  assert.equal(game.lastInput(), before, "the scroll did not strafe");

  await game.status(GLASSES_SN, "connected");
  assert.equal(game.sdk.calls.rebuild, 2, "a late connected leaves the running page alone");
  await game.assertRunning("after the late connected");
  await game.tap();
  assert.equal(game.lastInput(), "move_up", "the next tap plays");
});

scenario("a double-tap that wakes the game does not open the exit dialog", glassesInfo(), async (game) => {
  await game.start();
  await game.status(GLASSES_SN, "connectionFailed");
  await game.event(DOUBLE_CLICK);
  await game.wait(200);
  await game.event(DOUBLE_CLICK); // firmware duplicate
  await game.assertRunning("after the double-tap");
  assert.deepEqual(game.sdk.calls.shutdown, []);
  await game.event(DOUBLE_CLICK);
  assert.deepEqual(game.sdk.calls.shutdown, [1], "the next double-tap on the home row does");
});

for (const [name, getDeviceInfo] of [
  ["has no serial", glassesInfo("g2", "")],
  ["describes the ring", glassesInfo("ring1", RING_SN)],
  ["is null", async () => null],
  ["fails", async () => { throw new Error("no device info"); }],
  ["throws", () => { throw new Error("not supported"); }],
  ["never arrives", never],
]) {
  scenario(`device info ${name}: any device's status counts, input still wakes`, getDeviceInfo, async (game) => {
    await game.start();
    await game.assertRunning("startup does not wait for the lookup");
    await game.wait(5000);
    await game.status(RING_SN, "disconnected");
    await game.assertPaused("serial unknown, as before");
    await game.status(GLASSES_SN, "connected");
    await game.assertRunning("after connected");
    await game.status(GLASSES_SN, "disconnected");
    await game.assertPaused("after the glasses disconnected");
    await game.tap();
    await game.assertRunning("after the tap");
  });
}

scenario("a glasses status without a serial counts, although the glasses' serial is known", glassesInfo(), async (game) => {
  await game.start();
  await game.status(undefined, "disconnected");
  await game.assertPaused("it may be the glasses");
  await game.status(undefined, "connected");
  await game.assertRunning("after connected");
});

scenario("input does not wake a backgrounded game", glassesInfo(), async (game) => {
  await game.start();
  await game.event(FOREGROUND_EXIT);
  await game.tap();
  await game.assertPaused("in the background");
  await game.status(GLASSES_SN, "disconnected");
  await game.tap();
  await game.assertPaused("in the background and disconnected");
  await game.event(FOREGROUND_ENTER);
  await game.assertRunning("back in the foreground");
  await game.status(GLASSES_SN, "disconnected");
  await game.assertPaused("a disconnect after the return is not taken for a repeat");
});

scenario("input does not wake the game while the exit dialog is open", glassesInfo(), async (game) => {
  await game.start();
  await game.event(DOUBLE_CLICK);
  assert.deepEqual(game.sdk.calls.shutdown, [1]);
  await game.event(FOREGROUND_ENTER);
  await game.status(GLASSES_SN, "disconnected");
  await game.tap();
  await game.assertPaused("dialog open");
  await game.event(FOREGROUND_EXIT); // "No"
  await game.assertRunning("dialog dismissed");
});

for (const [name, hostClearsPage] of [["", true], [" without a foreground event before it", false]]) {
  scenario(`a tap ends the pause of a late "No"${name}`, glassesInfo(), async (game) => {
    await game.start();
    await game.event(DOUBLE_CLICK);
    if (hostClearsPage) await game.event(FOREGROUND_ENTER);
    await game.wait(25_000);
    await game.event(FOREGROUND_EXIT); // "No", or a real background
    await game.assertPaused("not known which");

    const rebuilds = game.sdk.calls.rebuild;
    const before = game.lastInput();
    await game.event(IMU);
    await game.assertPaused("motion data is not the player");
    await game.tap();
    assert.equal(game.sdk.calls.rebuild, rebuilds + 1, "the page is set up again");
    await game.assertRunning("after the tap");
    assert.equal(game.lastInput(), before, "the tap did not reach the game");
    await game.tap();
    assert.equal(game.lastInput(), "move_up", "the next tap plays");

    await game.event(FOREGROUND_EXIT);
    await game.tap();
    await game.assertPaused("a later background is an ordinary one");
  });
}

scenario("a late \"No\" after a reconnect behind the dialog still yields to input", glassesInfo(), async (game) => {
  await game.start();
  await game.event(DOUBLE_CLICK);
  await game.event(FOREGROUND_ENTER);
  await game.wait(21_000);
  await game.status(GLASSES_SN, "disconnected");
  await game.status(GLASSES_SN, "connected");
  await game.event(FOREGROUND_EXIT);
  await game.assertPaused("not known which");
  await game.tap();
  await game.assertRunning("after the tap");
});

scenario("a \"No\" in time keeps the game running", glassesInfo(), async (game) => {
  await game.start();
  await game.event(DOUBLE_CLICK);
  await game.event(FOREGROUND_ENTER);
  await game.wait(5000);
  await game.event(FOREGROUND_EXIT);
  await game.assertRunning("dialog dismissed");
  assert.equal(game.sdk.calls.rebuild, 1, "only the dialog's own rebuild");
  await game.wait(20_000);
  await game.event(FOREGROUND_EXIT);
  await game.tap();
  await game.assertPaused("a later background is an ordinary one");
});

scenario("a real background after an expired dialog resumes as usual", glassesInfo(), async (game) => {
  await game.start();
  await game.event(DOUBLE_CLICK);
  await game.event(FOREGROUND_ENTER);
  await game.wait(25_000);
  await game.event(FOREGROUND_EXIT);
  const rebuilds = game.sdk.calls.rebuild;
  await game.event(FOREGROUND_ENTER);
  await game.assertRunning("back in the foreground");
  await game.tap();
  assert.equal(game.lastInput(), "move_up", "the first tap plays");
  assert.equal(game.sdk.calls.rebuild, rebuilds + 1, "one rebuild, for the return");
  await game.event(FOREGROUND_EXIT);
  await game.tap();
  await game.assertPaused("a later background is an ordinary one");
});

scenario("a new exit request starts over", glassesInfo(), async (game) => {
  await game.start();
  await game.event(DOUBLE_CLICK);
  await game.wait(25_000);
  await game.event(DOUBLE_CLICK);
  assert.deepEqual(game.sdk.calls.shutdown, [1, 1]);
  await game.event(FOREGROUND_EXIT); // "No" in time
  await game.assertRunning("dialog dismissed");
  await game.event(FOREGROUND_EXIT);
  await game.tap();
  await game.assertPaused("a later background is an ordinary one");
});

scenario("degraded recovery resends a deferred board before the next tick", glassesInfo(), async (game) => {
  await game.start();
  game.runtime.applyAction("toggle_pause");
  await flush();

  // Keep the link failing until the third storage timeout. A failed text
  // upgrade does not reset the timeout streak.
  game.sdk.getLocalStorage = never;
  const frames = [];
  game.sdk.textContainerUpgrade = async (payload) => {
    frames.push(payload.content);
    return false;
  };
  for (let i = 0; i < 3; i++) {
    void game.transport.readStorage("test");
    await game.wait(i === 2 ? 2800 : 3000);
  }

  // The next game tick moves the road. Admit a tick 20 ms before it so
  // the new board is deferred past the storage timeout at 9000 ms.
  game.runtime.getGameState().tickCount = 3;
  game.runtime.applyAction("toggle_pause");
  await game.wait(150);
  await game.transport.updateText(2, "screen", "previous frame", "tick");
  await game.wait(20);
  const current = game.runtime.getCurrentDeviceText();
  assert.equal(game.runtime.getGameState().tickCount, 4);
  assert.equal(frames.includes(current), false);
  await game.wait(30);
  assert.equal(game.runtime.isPaused(), true);
  const count = frames.length;
  await game.wait(2999);
  assert.equal(frames.length, count);
  await game.wait(1);
  assert.equal(game.runtime.getRunState(), "running");
  assert.equal(game.runtime.getGameState().tickCount, 4);
  assert.deepEqual(frames.slice(count), [current]);
});

scenario("input leaves the transport's own backoff alone", glassesInfo(), async (game) => {
  await game.start();
  game.sdk.hangText = true;
  while (game.runtime.getRunState() === "running") await game.wait(500);
  await game.tap();
  assert.equal(game.runtime.getRunState(), "paused", "the backoff is running");
  assert.equal(game.sdk.calls.rebuild, 0);
  game.sdk.hangText = false;
  await game.wait(3000);
  await game.assertRunning("after the backoff");
});

scenario("the transport's backoff does not resume a disconnected game", glassesInfo(), async (game) => {
  await game.start();
  game.sdk.hangText = true;
  await game.wait(9500); // two timeouts, the third send under way
  assert.equal(game.runtime.getRunState(), "running");
  await game.status(GLASSES_SN, "disconnected");
  await game.wait(10_000);
  await game.assertPaused("still disconnected");
  game.sdk.hangText = false;
  await game.tap();
  await game.assertRunning("after the tap");
});

scenario("input does not end a pause the player chose", glassesInfo(), async (game) => {
  await game.start();
  game.runtime.applyAction("toggle_pause");
  await game.status(GLASSES_SN, "disconnected");
  await game.tap();
  await game.wait(3000);
  assert.equal(game.runtime.getGameState().runState, "paused");
});

scenario("connected during a running game does not rebuild the page", glassesInfo(), async (game) => {
  await game.start();
  await game.status(GLASSES_SN, "connected");
  await game.status(GLASSES_SN, undefined); // the SDK fills in "none"
  await game.status(GLASSES_SN, "connected");
  assert.equal(game.sdk.calls.rebuild, 0);
  await game.assertRunning("after the repeats");
});

scenario("glasses statuses under another serial than getDeviceInfo's are ignored: a real disconnect does NOT pause", glassesInfo(), async (game) => {
  await game.start();
  await game.status("G2-GLASSES-01-L", "disconnected");
  await game.assertRunning("taken for another device");
});

scenario("connected while the exit dialog has cleared the page sets it up again", glassesInfo(), async (game) => {
  await game.start();
  await game.event(DOUBLE_CLICK); // no FOREGROUND_ENTER, so nothing else rebuilds it
  await game.status(GLASSES_SN, "connected");
  assert.equal(game.sdk.calls.rebuild, 1);
  await game.assertRunning("after the rebuild");
});

/** Makes every rebuild wait; returns the function that answers the pending one. */
function holdRebuild(game) {
  let answer = null;
  game.sdk.answerRebuild = () => new Promise((resolve) => (answer = resolve));
  return async (ok) => {
    answer(ok);
    await flush();
  };
}

const RECOVERIES = {
  connected: async (game) => {
    await game.status(GLASSES_SN, "disconnected");
    await game.status(GLASSES_SN, "connected");
  },
  "a tap after a disconnect": async (game) => {
    await game.status(GLASSES_SN, "disconnected");
    await game.tap();
  },
  "\"No\" after a disconnect behind the dialog": async (game) => {
    await game.event(DOUBLE_CLICK);
    await game.status(GLASSES_SN, "disconnected");
    await game.event(FOREGROUND_EXIT);
  },
  "a tap after a late \"No\"": async (game) => {
    await game.event(DOUBLE_CLICK);
    await game.wait(25_000);
    await game.event(FOREGROUND_EXIT);
    await game.tap();
  },
  "the return to the foreground": async (game) => {
    await game.event(FOREGROUND_EXIT);
    await game.event(FOREGROUND_ENTER);
  },
};

for (const [name, recover] of Object.entries(RECOVERIES)) {
  scenario(`recovery by ${name} waits for the page`, glassesInfo(), async (game) => {
    await game.start();
    const before = game.lastInput();
    const answer = holdRebuild(game);
    await recover(game);
    await game.assertPaused("while the page is being set up");
    await game.tap();
    await game.event(SCROLL);
    await game.event(DOUBLE_CLICK);
    assert.equal(game.sdk.calls.rebuild, 1, "input starts no second setup");
    await answer(false);
    await game.tap();
    await game.wait(300);
    assert.equal(game.runtime.getRunState(), "paused", "while a retry is due");
    assert.equal(game.sdk.calls.rebuild, 1, "input does not bring the retry forward");
    await game.wait(3000);
    assert.equal(game.sdk.calls.rebuild, 2);
    assert.equal(game.runtime.getRunState(), "paused", "while the retry is under way");
    await answer(true);
    await game.assertRunning("once the page is there");
    assert.equal(game.lastInput(), before, "no input reached the game meanwhile");
    await game.tap();
    assert.equal(game.lastInput(), "move_up", "the next tap plays");
  });
}

for (const [name, interrupt, end] of [
  ["a background", (game) => game.event(FOREGROUND_EXIT), (game) => game.event(FOREGROUND_ENTER)],
  ["a disconnect", (game) => game.status(GLASSES_SN, "disconnected"), (game) => game.status(GLASSES_SN, "connected")],
  ["a hidden phone page", (game) => game.runtime.pause("phone page hidden"), (game) => game.runtime.resume("phone page shown")],
]) {
  scenario(`${name} during the page setup wins over the pending resume`, glassesInfo(), async (game) => {
    await game.start();
    const answer = holdRebuild(game);
    await RECOVERIES.connected(game);
    await interrupt(game);
    await answer(true);
    await game.assertPaused("although the page is there");
    game.sdk.answerRebuild = async () => true;
    await end(game);
    await flush();
    await game.assertRunning("after its own end");
  });
}

scenario("a pause the player chose outlasts the pending resume", glassesInfo(), async (game) => {
  await game.start();
  game.runtime.applyAction("toggle_pause");
  const answer = holdRebuild(game);
  await RECOVERIES.connected(game);
  await answer(true);
  await game.wait(3000);
  assert.equal(game.runtime.getGameState().runState, "paused");
});

scenario("input tries again after page setup gave up", glassesInfo(), async (game) => {
  await game.start();
  game.sdk.answerRebuild = async () => false;
  await RECOVERIES["the return to the foreground"](game);
  await game.wait(60_000);
  const rebuilds = game.sdk.calls.rebuild;
  await game.assertPaused("no page");
  assert.equal(game.sdk.calls.rebuild, rebuilds, "gave up");
  game.sdk.answerRebuild = async () => true;
  await game.tap();
  await game.assertRunning("after the tap");
});

scenario("a page setup that hangs until the transport backs off still ends in a running game", glassesInfo(), async (game) => {
  await game.start();
  game.sdk.answerRebuild = never;
  await RECOVERIES.connected(game);
  await game.wait(30_000);
  await game.assertPaused("no page");
  game.sdk.answerRebuild = async () => true;
  await game.wait(30_000);
  await game.assertRunning("once the page is there");
});

function countLookups(game) {
  const lookup = game.sdk.getDeviceInfo;
  const count = { calls: 0 };
  game.sdk.getDeviceInfo = () => {
    count.calls += 1;
    return lookup();
  };
  return count;
}

for (const [name, answers] of [
  ["success", [0]],
  ["a permanent failure", [1]],
]) {
  scenario(`the serial lookup waits for the first page setup: ${name}`, glassesInfo(), async (game) => {
    const lookups = countLookups(game);
    let answer;
    game.sdk.answerSetup = () => new Promise((resolve) => (answer = resolve));
    await game.start();
    await game.wait(2000);
    assert.equal(lookups.calls, 0, "setup under way");
    answer(answers[0]);
    await flush();
    assert.equal(lookups.calls, 1);
    await game.status(GLASSES_SN, "disconnected");
    await game.status(GLASSES_SN, "connected");
    assert.equal(lookups.calls, 1, "once is enough");
  });
}

scenario("the serial lookup waits for the first page setup: retries used up", glassesInfo(), async (game) => {
  const lookups = countLookups(game);
  game.sdk.answerSetup = async () => { throw new Error("busy"); };
  game.sdk.answerRebuild = async () => false;
  await game.start();
  await game.wait(10_000);
  assert.equal(lookups.calls, 0, "still retrying");
  await game.wait(30_000);
  assert.equal(lookups.calls, 1);
});

scenario("a ring disconnect during the first page setup is withdrawn afterwards", glassesInfo(), async (game) => {
  let answer;
  game.sdk.answerSetup = () => new Promise((resolve) => (answer = resolve));
  await game.start();
  await game.status(RING_SN, "disconnected");
  await game.assertPaused("whose status it is is not known yet");
  answer(0);
  await flush();
  await game.assertRunning("once the serial shows it was not the glasses");
});

scenario("a ring disconnect that cancels the first setup's retry is withdrawn", glassesInfo(), async (game) => {
  game.sdk.answerSetup = async () => { throw new Error("busy"); };
  await game.start();
  await game.status(RING_SN, "disconnected");
  await game.assertRunning("once the serial shows it was not the glasses");
});

scenario("the glasses' own connecting is not taken for connected", never, async (game) => {
  let answer;
  game.sdk.getDeviceInfo = () => new Promise((resolve) => (answer = resolve));
  await game.start();
  await game.status(GLASSES_SN, "connecting");
  await game.status(RING_SN, "disconnected");
  answer(await glassesInfo()());
  await flush();
  await game.assertPaused("the glasses are still connecting");
  await game.status(GLASSES_SN, "connected");
  await game.assertRunning("after the glasses connected");
});

/** Past the launch, when a FOREGROUND_ENTER can only be an overlay. */
async function startAndPlay(game) {
  await game.start();
  await game.wait(5000);
}

scenario("a system overlay pauses the game and its end resumes it", glassesInfo(), async (game) => {
  await startAndPlay(game);
  await game.event(FOREGROUND_ENTER);
  await game.assertPaused("behind the overlay");
  assert.equal(game.sdk.calls.rebuild, 0, "no page setup behind the overlay");
  await game.event(FOREGROUND_EXIT);
  assert.equal(game.sdk.calls.rebuild, 1, "one page setup once it is gone");
  await game.assertRunning("after the overlay");
  await game.tap();
  assert.equal(game.lastInput(), "move_up", "the first tap plays");

  await game.event(FOREGROUND_EXIT);
  await game.tap();
  await game.assertPaused("a later background is an ordinary one");
  await game.event(FOREGROUND_ENTER);
  await game.wait(200);
  assert.equal(game.runtime.getRunState(), "running", "and ends as usual");
});

scenario("foreground events reported twice count once", glassesInfo(), async (game) => {
  await startAndPlay(game);
  const twice = async (event) => {
    await game.event(event);
    await game.wait(100);
    await game.event(event);
  };
  await twice(FOREGROUND_ENTER);
  await game.assertPaused("behind the overlay");
  await twice(FOREGROUND_EXIT);
  await game.assertRunning("after the overlay");
  assert.equal(game.sdk.calls.rebuild, 1);
  await twice(FOREGROUND_EXIT);
  await game.assertPaused("in the background");
  await twice(FOREGROUND_ENTER);
  await game.assertRunning("back in the foreground");
  await game.event(DOUBLE_CLICK);
  await twice(FOREGROUND_ENTER);
  await game.wait(2000);
  await twice(FOREGROUND_EXIT);
  await game.assertRunning("after a \"No\"");
});

for (const [serial, info] of [["known", glassesInfo()], ["unknown", async () => null]]) {
  for (const [order, first, second] of [
    ["status first", "status", "overlay"],
    ["overlay first", "overlay", "status"],
  ]) {
    scenario(`ring disconnect with its system message, serial ${serial}, ${order}`, info, async (game) => {
      await startAndPlay(game);
      const act = {
        status: () => game.status(RING_SN, "disconnected"),
        overlay: () => game.event(FOREGROUND_ENTER),
      };
      await act[first]();
      await act[second]();
      await game.assertPaused("behind the message");
      await game.event(FOREGROUND_EXIT);
      await game.assertRunning("after the message");
      await game.status(GLASSES_SN, "disconnected");
      await game.assertPaused("a real disconnect afterwards still counts");
    });
  }
}

scenario("a glasses connected status behind an overlay does not resume the game", glassesInfo(), async (game) => {
  await startAndPlay(game);
  await game.event(FOREGROUND_ENTER);
  await game.status(GLASSES_SN, "disconnected");
  await game.status(GLASSES_SN, "connected");
  await game.assertPaused("still behind the overlay");
  await game.event(FOREGROUND_EXIT);
  await game.assertRunning("after the overlay");
});

scenario("input wakes the game when an overlay never reports its end", glassesInfo(), async (game) => {
  await startAndPlay(game);
  const before = game.lastInput();
  await game.event(FOREGROUND_ENTER);
  await game.assertPaused("no end reported");
  await game.tap();
  await game.assertRunning("after the tap");
  assert.equal(game.lastInput(), before, "the tap is not a hop");
  await game.event(FOREGROUND_EXIT); // very late end, or a real background
  await game.assertPaused("not known which");
  await game.tap();
  await game.assertRunning("after the second tap");
});

scenario("the tap that dismisses an overlay may come before the overlay's end", glassesInfo(), async (game) => {
  await startAndPlay(game);
  await game.event(FOREGROUND_ENTER);
  await game.tap();
  await game.wait(200);
  await game.event(FOREGROUND_EXIT);
  await game.assertRunning("no second pause");
});

scenario("two overlays without an end in between can't leave the game stuck", glassesInfo(), async (game) => {
  await startAndPlay(game);
  await game.event(FOREGROUND_ENTER);
  await game.wait(1000);
  await game.event(FOREGROUND_ENTER);
  await game.event(FOREGROUND_EXIT);
  await game.assertRunning("after the first end");
  await game.event(FOREGROUND_EXIT);
  await game.tap();
  await game.assertRunning("after the second end and a tap");
});

scenario("an overlay leaves a pause the player chose alone", glassesInfo(), async (game) => {
  await startAndPlay(game);
  game.runtime.applyAction("toggle_pause");
  await game.event(FOREGROUND_ENTER);
  await game.event(FOREGROUND_EXIT);
  await game.wait(3000);
  assert.equal(game.runtime.getGameState().runState, "paused");
});

scenario("an overlay during a page setup keeps the game paused until both are over", glassesInfo(), async (game) => {
  await startAndPlay(game);
  const answer = holdRebuild(game);
  await RECOVERIES.connected(game);
  await game.event(FOREGROUND_ENTER);
  await answer(true);
  await game.assertPaused("page there, overlay up");
  await game.event(FOREGROUND_EXIT);
  await game.assertPaused("overlay gone, page being set up");
  await answer(true);
  await game.assertRunning("both over");
});

scenario("the transport's backoff does not resume behind an overlay", glassesInfo(), async (game) => {
  await startAndPlay(game);
  game.sdk.hangText = true;
  while (game.runtime.getRunState() === "running") await game.wait(500);
  game.sdk.hangText = false;
  await game.event(FOREGROUND_ENTER);
  await game.wait(5000);
  await game.assertPaused("backoff over, overlay up");
  await game.event(FOREGROUND_EXIT);
  await game.assertRunning("after the overlay");
});

scenario("a foregroundEnter while the app comes up does not pause it", glassesInfo(), async (game) => {
  await game.start();
  await game.event(FOREGROUND_ENTER);
  await game.assertRunning("just launched");
  await game.tap();
  assert.equal(game.lastInput(), "move_up", "the first tap plays");
  await game.event(FOREGROUND_EXIT);
  await game.wait(500);
  assert.equal(game.runtime.getRunState(), "paused", "a background is still one");
});

for (const [outcome, getDeviceInfo, afterMs] of [
  ["found (model g2)", glassesInfo(), 0],
  ["empty (model g2)", glassesInfo("g2", ""), 0],
  ["empty (model ring1)", glassesInfo("ring1", RING_SN), 0],
  ["empty (no device info)", async () => null, 0],
  ["failed", async () => { throw new Error(`no answer from ${GLASSES_SN}`); }, 0],
  ["timed out", never, 4000],
]) {
  scenario(`the log says how the serial lookup went: ${outcome}`, getDeviceInfo, async (game) => {
    await game.start();
    await game.wait(afterMs);
    const text = [...console.log.mock.calls, ...console.warn.mock.calls].map((call) => call.arguments.join(" "));
    assert.deepEqual(
      text.filter((line) => line.includes("serial lookup")),
      [`[HoppyRoads][Lifecycle] serial lookup: ${outcome}`],
    );
    assert.ok(!text.some((line) => line.includes(GLASSES_SN) || line.includes(RING_SN)));
  });
}

scenario("the log panel holds a five-minute game and no serial number", never, async (game) => {
  const glassesSn = "S2QXWZ7K4JVB";
  const ringSn = "R9MFHT3NCPYD";
  let answer;
  game.sdk.getDeviceInfo = () => new Promise((resolve) => (answer = resolve));
  const originals = { window: global.window, document: global.document };
  global.window = { addEventListener() {} };
  const panel = { style: {}, setAttribute() {}, getAttribute: () => "false" };
  global.document = { getElementById: (id) => (id === "perf-console-panel" ? panel : null) };
  try {
    initDebugConsole();
    if (!isPerfDomConsoleEnabled()) return; // release build: no panel, no log

    await game.start();
    await game.status(glassesSn, "connected");
    answer(await glassesInfo("g2", glassesSn)());
    await game.wait(5000);
    await game.status(ringSn, "disconnected");
    await game.status(undefined, undefined);
    await game.event(FOREGROUND_ENTER);
    await game.event(FOREGROUND_EXIT);
    // The SDK's own logging, and an error that quotes a serial.
    console.log("device status changed", DeviceStatus.fromJson({ sn: ringSn }));
    console.error("[HoppyRoads] failed", new Error(`device ${glassesSn}`));

    for (let ms = 0; ms < 300_000; ms += 150) {
      await game.event({ type: "sysEvent", jsonData: { eventType: 1 + ((ms / 150) % 2), eventSource: 2 } });
      if (ms % 3000 === 0) await game.status(glassesSn, "connected");
      if (ms % 5000 === 0) await game.status(ringSn, "connected");
      await game.wait(150);
    }

    const text = global.window.__evenRoadsDebug.getText();
    for (const line of [
      /^\S+Z \[DEBUG\] debug console initialized$/m,
      /\[Status\] other device 1: connectType=connected isWearing=false isInCase=false battery=0$/m,
      /serial lookup: found/,
      /other device 1 was the glasses/,
      /\[Status\] other device 2: connectType=disconnected .* \(ignored\)$/m,
      /\[Status\] no serial: connectType=none/,
      /\[Status\] glasses: connectType=connected/,
      /\[Sys\] FOREGROUND_ENTER_EVENT \(4\)/,
      /\[Runtime\] pause: overlay appeared/,
      /\[Runtime\] resume waits for the page: overlay gone/,
      /\[Runtime\] resume: overlay gone/,
      /\[Sys\] SCROLL_TOP_EVENT \(1\) from TOUCH_EVENT_FROM_RING/,
      /failed Error: device \*\*\*/,
    ]) {
      assert.match(text, line);
    }
    assert.doesNotMatch(text, /device status changed/);
    for (const sn of [glassesSn, ringSn]) {
      for (let i = 0; i + 4 <= sn.length; i++) {
        assert.ok(!text.includes(sn.slice(i, i + 4)), "not even part of a serial");
      }
    }
  } finally {
    Object.assign(global, originals);
  }
});
