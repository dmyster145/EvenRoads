const test = require("node:test");
const assert = require("node:assert/strict");

function loadDebugConsoleModule() {
  const modulePath = require.resolve("../../.test-dist/debug/console.js");
  delete require.cache[modulePath];
  return require(modulePath);
}

test("initDebugConsole panel visibility matches DOM perf logging flag", () => {
  const panelAttributes = new Map();
  const panel = {
    style: {},
    setAttribute(name, value) {
      panelAttributes.set(name, String(value));
    },
    getAttribute(name) {
      return panelAttributes.has(name) ? panelAttributes.get(name) : null;
    },
  };

  const originalWindow = global.window;
  const originalDocument = global.document;
  global.window = {};
  global.document = {
    getElementById(id) {
      return id === "perf-console-panel" ? panel : null;
    },
  };

  try {
    const { isPerfDomConsoleEnabled } = require("../../.test-dist/perf/log.js");
    const { initDebugConsole } = loadDebugConsoleModule();
    initDebugConsole();

    if (isPerfDomConsoleEnabled()) {
      // Debug build: panel is shown and expanded.
      assert.equal(panel.style.display, "flex");
      assert.equal(panel.getAttribute("data-collapsed"), "false");
    } else {
      // Default build: panel is hidden.
      assert.equal(panel.style.display, "none");
      assert.equal(panel.getAttribute("data-collapsed"), "true");
    }
  } finally {
    global.window = originalWindow;
    global.document = originalDocument;
  }
});

test("the log panel is only on in the test build it was meant for", () => {
  const { LOG_PANEL_TEST_BUILD, assertLogPanelAllowed } = require("../../.test-dist/perf/log.js");
  const { version } = require("../../package.json");
  assert.equal(require("../../app.json").version, version);
  assertLogPanelAllowed(version); // throws if a release still has the panel on
  if (LOG_PANEL_TEST_BUILD !== "") {
    assert.throws(() => assertLogPanelAllowed(`${LOG_PANEL_TEST_BUILD}1`), /LOG_PANEL_TEST_BUILD/);
  }
});

test("the copy button copies the whole log, whichever way the webview allows", async (t) => {
  const { isPerfDomConsoleEnabled } = require("../../.test-dist/perf/log.js");
  if (!isPerfDomConsoleEnabled()) return;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(console, "log", () => {});

  class HTMLButtonElement {
    addEventListener(type, handler) {
      this[type] = handler;
    }
  }
  class HTMLPreElement {}
  const button = new HTMLButtonElement();
  const output = new HTMLPreElement();
  const panel = { style: {}, setAttribute() {}, getAttribute: () => "false" };
  let selected = "";
  let execCommand = () => true;
  let writeText = () => new Promise(() => {});
  const fakes = {
    HTMLButtonElement,
    HTMLPreElement,
    window: {},
    navigator: { clipboard: { writeText: (text) => writeText(text) } },
    document: {
      getElementById: (id) =>
        ({ "perf-console-panel": panel, "perf-console-copy": button, "perf-console-output": output })[id] ?? null,
      createElement: () => ({
        style: {},
        setAttribute() {},
        focus() {},
        select() {},
        remove() {},
        setSelectionRange(start, end) {
          selected = this.value.slice(start, end);
        },
      }),
      body: { appendChild() {} },
      execCommand: () => execCommand(),
    },
  };
  const originals = {};
  for (const [name, value] of Object.entries(fakes)) {
    originals[name] = Object.getOwnPropertyDescriptor(global, name);
    Object.defineProperty(global, name, { value, configurable: true, writable: true });
  }
  const click = async () => {
    button.textContent = "";
    button.click();
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  try {
    loadDebugConsoleModule().initDebugConsole();
    for (let i = 0; i < 5000; i++) console.log(`[HoppyRoads] line ${i}.`);

    await click();
    assert.equal(button.textContent, "Copied", "although the clipboard API never settles");
    assert.match(selected, /line 4999\./);
    assert.match(selected, /line 1000\./, "more than the page shows");
    assert.doesNotMatch(selected, /line 999\./, "the oldest lines go first");
    t.mock.timers.tick(16);
    assert.equal(output.textContent.split("\n").length, 200);

    execCommand = () => false;
    let written = "";
    writeText = async (text) => {
      written = text;
    };
    await click();
    assert.equal(button.textContent, "Copied");
    assert.match(written, /line 4999\./);

    writeText = () => new Promise(() => {});
    await click();
    assert.equal(button.textContent, "", "no answer yet");
    t.mock.timers.tick(1000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(button.textContent, "Copy failed");
  } finally {
    for (const [name, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(global, name, descriptor);
      else delete global[name];
    }
  }
});
