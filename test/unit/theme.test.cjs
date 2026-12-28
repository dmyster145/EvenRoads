const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");
const { createThemeController } = require("../../.test-dist/app/theme.js");
const { createThemeStorage } = require("../../.test-dist/app/theme-storage.js");

const key = "hoppyroads-theme";

function makeSystem(matches = false) {
  const system = new EventTarget();
  system.matches = matches;
  system.change = (dark) => {
    system.matches = dark;
    system.dispatchEvent(new Event("change"));
  };
  return system;
}

function makeLocal(value = null) {
  const values = new Map([[key, value]]);
  return {
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, next) => values.set(name, next),
  };
}

function pendingRead() {
  let finish;
  const result = new Promise((resolve) => { finish = resolve; });
  return { get: () => result, finish };
}

test("system changes are live until a toggle fixes the choice", async () => {
  const root = { dataset: {} };
  const system = makeSystem();
  const saved = [];
  const theme = createThemeController({
    root, system,
    save: (value) => saved.push(value),
    load: async () => null,
  });
  const snapshots = [];
  const unsubscribe = theme.subscribe(() => snapshots.push(theme.isDark()));
  assert.equal(theme.isDark(), false);
  await theme.restore();
  system.change(true);
  assert.equal(root.dataset.theme, undefined);
  theme.toggle();
  assert.equal(root.dataset.theme, "light");
  system.change(false);
  system.change(true);
  assert.equal(theme.isDark(), false);
  theme.toggle();
  assert.equal(root.dataset.theme, "dark");
  system.change(false);
  unsubscribe();
  system.change(true);
  assert.deepEqual(saved, ["light", "dark"]);
  assert.deepEqual(snapshots, [false, true, false, false, false, true, true]);
});

test("restore applies a valid choice and ignores invalid values", async () => {
  const root = { dataset: { theme: "auto" } };
  const system = makeSystem(true);
  let stored = "invalid";
  const theme = createThemeController({
    root, system, save: () => {}, load: async () => stored,
  });
  assert.equal(theme.isDark(), true);
  await theme.restore();
  assert.equal(root.dataset.theme, "auto");
  stored = "light";
  await theme.restore();
  assert.equal(theme.isDark(), false);
  assert.equal(root.dataset.theme, "light");
});

test("a toggle before or during restore wins over a late result", async () => {
  for (const beforeRead of [true, false]) {
    const root = { dataset: {} };
    const read = pendingRead();
    const theme = createThemeController({
      root, system: makeSystem(), save: () => {}, load: read.get,
    });
    if (beforeRead) theme.toggle();
    const restoring = theme.restore();
    if (!beforeRead) theme.toggle();
    read.finish("light");
    await restoring;
    assert.equal(root.dataset.theme, "dark");
  }
});

function firstPaint(localStorage) {
  const html = readFileSync("index.html", "utf8");
  const script = html.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/)[1];
  const documentElement = { dataset: {} };
  runInNewContext(script, { document: { documentElement }, localStorage });
  return documentElement;
}

test("first paint applies only a valid local choice and tolerates missing storage", () => {
  for (const choice of ["light", "dark"]) {
    assert.equal(firstPaint(makeLocal(choice)).dataset.theme, choice);
  }
  assert.equal(firstPaint(makeLocal("auto")).dataset.theme, undefined);
  assert.equal(firstPaint(undefined).dataset.theme, undefined);
});

test("the switch reflects the first-paint choice and works before the bridge", (t) => {
  const localStorage = makeLocal("dark");
  const documentElement = firstPaint(localStorage);
  const previousWindow = global.window;
  const previousDocument = global.document;
  global.document = { documentElement };
  global.window = { localStorage, matchMedia: () => makeSystem(false) };
  t.after(() => {
    global.window = previousWindow;
    global.document = previousDocument;
  });
  const react = require("react");
  t.mock.method(react, "useSyncExternalStore", (subscribe, getSnapshot) => getSnapshot());
  const { ThemeToggle } = require("../../.test-dist/companion/phone-theme.js");
  const button = ThemeToggle();
  assert.equal(button.props.role, "switch");
  assert.equal(button.props["aria-checked"], true);
  button.props.onClick();
  assert.equal(localStorage.getItem(key), "light");
  assert.equal(ThemeToggle().props["aria-checked"], false);
});

test("storage prefers local and copies only valid SDK choices back", async (t) => {
  const local = makeLocal("light");
  const storage = createThemeStorage(key, () => local);
  const get = t.mock.fn(async () => "dark");
  await storage.connect({ get, set: async () => {} });
  assert.equal(await storage.load(), "light");
  assert.equal(get.mock.callCount(), 0);
  local.setItem(key, "auto");
  assert.equal(await storage.load(), "dark");
  assert.equal(local.getItem(key), "dark");
  assert.deepEqual(get.mock.calls[0].arguments, [key]);
  local.setItem(key, "auto");
  await storage.connect({ get: async () => "invalid", set: async () => {} });
  assert.equal(await storage.load(), null);
  assert.equal(local.getItem(key), "auto");
});

test("connect sends the latest choice saved before the SDK was ready", async () => {
  const local = makeLocal();
  const storage = createThemeStorage(key, () => local);
  await storage.save("light");
  const saving = storage.save("dark");
  assert.equal(local.getItem(key), "dark");
  await saving;
  const writes = [];
  await storage.connect({
    get: async () => null,
    set: async (name, value) => writes.push([name, value]),
  });
  assert.deepEqual(writes, [[key, "dark"]]);
});

test("a save or local write during an SDK read wins in memory and storage", async () => {
  for (const source of ["save", "local", "save without local storage"]) {
    const local = makeLocal();
    const available = source !== "save without local storage";
    const storage = createThemeStorage(key, () => available ? local : undefined);
    const read = pendingRead();
    const writes = [];
    await storage.connect({
      get: read.get,
      set: async (name, value) => writes.push([name, value]),
    });
    const loading = storage.load();
    if (source === "local") local.setItem(key, "light");
    else await storage.save("light");
    read.finish("dark");
    assert.equal(await loading, "light");
    assert.equal(local.getItem(key), available ? "light" : null);
    assert.deepEqual(writes, source === "local" ? [] : [[key, "light"]]);
  }
});

test("missing or throwing local storage and rejected SDK calls are harmless", async () => {
  const fail = () => { throw new Error("unavailable"); };
  const reject = async () => fail();
  for (const local of [() => undefined, fail, () => ({ getItem: fail, setItem: fail })]) {
    const storage = createThemeStorage(key, local);
    await storage.connect({ get: reject, set: reject });
    assert.equal(await storage.load(), null);
    await storage.save("dark");
    await storage.connect({ get: reject, set: reject });
    assert.equal(await storage.load(), "dark");
  }
});

test("system and explicit dark mode use identical CSS declarations", () => {
  const css = readFileSync("src/styles/app.css", "utf8");
  const system = css.match(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^}]+)\}/);
  const manual = css.match(/:root\[data-theme="dark"\]\s*\{([^}]+)\}/);
  assert.ok(system && manual);
  assert.equal(system[1].replace(/\s+/g, " "), manual[1].replace(/\s+/g, " "));
  assert.match(manual[1], /color-scheme: dark;/);
});
