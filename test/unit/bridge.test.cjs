/**
 * Tests for the Transport layer (was previously named "bridge"). The bridge
 * itself is now a thin composition root; the load-bearing coalescing/priority/
 * timeout logic lives in Transport.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const { Transport } = require("../../.test-dist/evenhub/transport.js");
const {
  setPerfNowProvider,
  resetPerfLogState,
  isPerfLoggingEnabled,
} = require("../../.test-dist/perf/log.js");

function createFakeSdkBridge(options = {}) {
  const sent = [];
  const delayMs = options.delayMs ?? 0;
  const setupResult = options.setupResult ?? 0; // 0 = success
  const setupError = options.setupError ?? null;
  const textError = options.textError ?? null;
  const textErrorOnce = options.textErrorOnce ?? false;
  const shutdownError = options.shutdownError ?? null;
  let didThrowTextError = false;

  return {
    sent,
    async createStartUpPageContainer() {
      if (setupError) throw setupError;
      return setupResult;
    },
    async rebuildPageContainer() {
      if (setupError) throw setupError;
      return setupResult === 0;
    },
    async textContainerUpgrade(payload) {
      if (textError && (!textErrorOnce || !didThrowTextError)) {
        didThrowTextError = true;
        throw textError;
      }
      sent.push(payload.content);
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      return true;
    },
    async shutDownPageContainer() {
      if (shutdownError) throw shutdownError;
      return true;
    },
    async setLocalStorage() {
      return true;
    },
    async getLocalStorage() {
      return null;
    },
  };
}

async function withFakeClock(run) {
  let now = 1000;
  setPerfNowProvider(() => now);
  resetPerfLogState();
  const clock = {
    set(value) {
      now = value;
    },
    advance(delta) {
      now += delta;
    },
  };
  try {
    await run(clock);
  } finally {
    setPerfNowProvider(null);
    resetPerfLogState();
  }
}

test("setupPage returns 'ok' when sdk bridge resolves success", async () => {
  const transport = new Transport();
  const fake = createFakeSdkBridge();
  transport.setBridge(fake);
  const result = await transport.setupPage({});
  assert.equal(result, "ok");
});

test("setupPage returns 'retry' when sdk bridge is missing", async () => {
  const transport = new Transport();
  const result = await transport.setupPage({});
  assert.equal(result, "retry");
});

test("setupPage returns 'permanent' on invalid/oversize/oom result", async () => {
  const transport = new Transport();
  const fake = createFakeSdkBridge({ setupResult: 1 }); // invalid
  transport.setBridge(fake);
  const result = await transport.setupPage({});
  assert.equal(result, "permanent");
});

test("setupPage returns 'retry' when sdk throws", async () => {
  const transport = new Transport();
  const fake = createFakeSdkBridge({ setupError: new Error("setup failed") });
  transport.setBridge(fake);
  const result = await transport.setupPage({});
  assert.equal(result, "retry");
});

test("updateText coalesces in-flight updates and sends latest payload", async () => {
  const transport = new Transport();
  const fake = createFakeSdkBridge({ delayMs: 8 });
  transport.setBridge(fake);

  const p1 = transport.updateText(2, "screen", "A");
  const p2 = transport.updateText(2, "screen", "B");
  const p3 = transport.updateText(2, "screen", "C");

  await Promise.all([p1, p2, p3]);
  // Allow the queued send loop to drain.
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(fake.sent, ["A", "C"]);
});

test("updateText returns false when sdk bridge is missing", async () => {
  const transport = new Transport();
  const ok = await transport.updateText(2, "screen", "frame");
  assert.equal(ok, false);
});

async function flushSends() {
  await new Promise((resolve) => setImmediate(resolve));
}

function timerTest(name, run) {
  test(name, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1000 });
    setPerfNowProvider(() => Date.now());
    const transport = new Transport();
    const fake = createFakeSdkBridge();
    transport.setBridge(fake);
    const send = (content, priority = "tick") => transport.updateText(2, "screen", content, priority);
    const wait = async (ms) => {
      t.mock.timers.tick(ms);
      await flushSends();
    };
    try {
      await run({ transport, fake, send, wait, t });
    } finally {
      transport.dropQueue();
      setPerfNowProvider(null);
      resetPerfLogState();
    }
  });
}

timerTest("queued input keeps its priority and takes the newest tick", async ({ transport, fake, send, wait }) => {
  fake.textContainerUpgrade = async (payload) => {
    fake.sent.push(payload.content);
    await new Promise((resolve) => setTimeout(resolve, 10));
    return true;
  };
  await send("tick-0");
  await send("input-1", "input");
  const priority = transport.queuedText.priority;
  assert.equal(await send("tick-2"), true);
  assert.equal(transport.queuedText.priority, priority);
  assert.equal(transport.queuedText.content, "tick-2");
  assert.equal(transport.deferredTimer, null);
  await wait(10);
  await wait(10);
  assert.deepEqual(fake.sent, ["tick-0", "tick-2"]);
});

test("in-flight duplicate payload cancels stale queued update", async () => {
  const transport = new Transport();
  const fake = createFakeSdkBridge({ delayMs: 8 });
  transport.setBridge(fake);

  const p1 = transport.updateText(2, "screen", "state-A", "tick");
  const p2 = transport.updateText(2, "screen", "state-B", "input");
  const p3 = transport.updateText(2, "screen", "state-A", "tick");

  await Promise.all([p1, p2, p3]);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(fake.sent, ["state-A"]);
});

test("updateText skips unchanged content while idle", async () => {
  const transport = new Transport();
  const fake = createFakeSdkBridge();
  transport.setBridge(fake);

  await transport.updateText(2, "screen", "same");
  await new Promise((r) => setTimeout(r, 5));
  await transport.updateText(2, "screen", "same");
  await new Promise((r) => setTimeout(r, 5));
  await transport.updateText(2, "screen", "different");
  await new Promise((r) => setTimeout(r, 5));

  assert.deepEqual(fake.sent, ["same", "different"]);
});

timerTest("recent input defers only the newest tick until 85 ms", async ({ fake, send, wait }) => {
  await send("input-0", "input");
  await wait(20);
  assert.equal(await send("tick-1"), true);
  await wait(30);
  assert.equal(await send("tick-2"), true);
  await wait(34);
  assert.deepEqual(fake.sent, ["input-0"]);
  await wait(1);
  await wait(200);
  assert.deepEqual(fake.sent, ["input-0", "tick-2"]);
});

timerTest("ticks inside 150 ms deliver the newest at the deadline", async ({ fake, send, wait }) => {
  await send("tick-0");
  await wait(20);
  await send("tick-1");
  await wait(100);
  await send("tick-2");
  await wait(29);
  assert.deepEqual(fake.sent, ["tick-0"]);
  await wait(1);
  assert.deepEqual(fake.sent, ["tick-0", "tick-2"]);
  await send("tick-3");
  await wait(149);
  assert.deepEqual(fake.sent, ["tick-0", "tick-2"]);
  await wait(1);
  assert.deepEqual(fake.sent, ["tick-0", "tick-2", "tick-3"]);
});

timerTest("the later of the two limits wins", async ({ fake, send, wait }) => {
  await send("A");
  await wait(100);
  await send("B", "input");
  await wait(10);
  await send("C");
  await wait(74);
  assert.deepEqual(fake.sent, ["A", "B"]);
  await wait(1);
  assert.deepEqual(fake.sent, ["A", "B", "C"]);
});

timerTest("input replaces a deferred tick immediately", async ({ fake, send, wait }) => {
  await send("A");
  await wait(20);
  await send("B");
  await send("C", "input");
  await flushSends();
  assert.deepEqual(fake.sent, ["A", "C"]);
  await wait(200);
  assert.deepEqual(fake.sent, ["A", "C"]);
});

timerTest("returning to A cancels deferred B", async ({ fake, send, wait }) => {
  await send("A");
  await wait(20);
  await send("B");
  assert.equal(await send("A"), true);
  await wait(200);
  assert.deepEqual(fake.sent, ["A"]);
});

for (const method of ["discardInFlight", "dropQueue"]) {
  timerTest(`${method} cancels the deferred tick and its timer`, async ({ transport, fake, send, wait, t }) => {
    await send("A");
    await wait(20);
    await send("B");
    const timer = transport.deferredTimer;
    assert.notEqual(timer, null);
    const clear = t.mock.method(globalThis, "clearTimeout");
    transport[method]();
    assert.equal(clear.mock.calls[0].arguments[0], timer);
    assert.equal(transport.deferredTimer, null);
    await wait(200);
    assert.deepEqual(fake.sent, ["A"]);
  });
}

timerTest("discardInFlight clears the queued frame behind an active send", async ({ transport, fake, send, wait }) => {
  let finish;
  fake.textContainerUpgrade = (payload) => {
    fake.sent.push(payload.content);
    return new Promise((resolve) => { finish = resolve; });
  };
  await send("A");
  await flushSends();
  await send("B", "input");
  transport.discardInFlight();
  finish(true);
  await wait(200);
  assert.deepEqual(fake.sent, ["A"]);
  assert.equal(transport.isBusy(), false);
});

timerTest("cleanup before SDK dispatch cancels the reserved frame", async ({ transport, fake, send, wait }) => {
  const accepted = send("old");
  transport.dropQueue();
  assert.equal(await accepted, true);
  await send("new", "input");
  await wait(200);
  assert.deepEqual(fake.sent, ["new"]);
});

test("transport stats track minSend across sends", async () => {
  const logs = [];
  const origLog = console.log;
  const perfEnabled = isPerfLoggingEnabled();
  console.log = (...args) => {
    const msg = args.join(" ");
    if (msg.includes("[Perf][Bridge]") && msg.includes("sends=")) logs.push(msg);
  };

  try {
    await withFakeClock(async (clock) => {
      const transport = new Transport();
      const fake = createFakeSdkBridge({ delayMs: 1 });
      transport.setBridge(fake);

      for (let i = 0; i < 25; i++) {
        clock.advance(1);
        await transport.updateText(2, "screen", `frame-${i}`);
        await new Promise((r) => setTimeout(r, 2));
      }

      clock.advance(5000);
      await transport.updateText(2, "screen", "flush");
      await new Promise((r) => setTimeout(r, 5));

      assert.equal(fake.sent.length, 26, "expected all queued updates to reach bridge transport");
    });

    if (perfEnabled) {
      assert.equal(logs.length >= 1, true, "expected at least one transport stats log line");
      assert.match(logs[0], /minSend=[0-9.]+ms/, "stats should include minSend field");
    } else {
      assert.equal(logs.length, 0, "expected no transport perf logs when perf logging is disabled");
    }
  } finally {
    console.log = origLog;
  }
});

test("dropQueue clears pending payload and dedupe baseline", async () => {
  const transport = new Transport();
  const fake = createFakeSdkBridge({ delayMs: 5 });
  transport.setBridge(fake);

  await transport.updateText(2, "screen", "A");
  await new Promise((r) => setTimeout(r, 20));
  transport.dropQueue();
  await transport.updateText(2, "screen", "A");
  await new Promise((r) => setTimeout(r, 20));

  // After dropQueue, the prior "A" baseline is cleared, so the next "A" sends.
  assert.deepEqual(fake.sent, ["A", "A"]);
});

timerTest("onDegraded fires after 3 consecutive text timeouts", async ({ transport, fake, send, wait }) => {
  fake.textContainerUpgrade = () => new Promise(() => {});
  let degradedCount = 0;
  transport.onDegraded(() => { degradedCount += 1; });
  for (let i = 0; i < 3; i++) {
    await send(`payload-${i}`);
    await flushSends();
    await wait(4000);
    assert.equal(degradedCount, i === 2 ? 1 : 0);
  }
});
