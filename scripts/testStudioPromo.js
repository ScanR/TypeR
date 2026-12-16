const assert = require("assert");
const babel = require("@babel/core");
const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(rootDir, "app_src", "studioPromo.js"), "utf8");
const transformed = babel.transformSync(source, {
  presets: [["@babel/preset-env", { modules: "commonjs" }]],
}).code;
const loaded = { exports: {} };
new Function("require", "module", "exports", transformed)(require, loaded, loaded.exports);

const {
  STUDIO_PROMO_REMIND_MS,
  closeStudioPromo,
  parseStudioPromo,
  shouldShowStudioPromo,
} = loaded.exports;

// The site's switch: off unless it is plainly on
assert.deepStrictEqual(parseStudioPromo({ studioPromo: { enabled: true, id: 1 } }), { id: 1 });
assert.deepStrictEqual(parseStudioPromo('{"studioPromo":{"enabled":true,"id":2}}'), { id: 2 });
assert.strictEqual(parseStudioPromo({ studioPromo: { enabled: false, id: 1 } }), null, "off");
assert.strictEqual(parseStudioPromo({ studioPromo: { enabled: "true", id: 1 } }), null, "only true turns it on");
assert.strictEqual(parseStudioPromo({ studioPromo: { enabled: true } }), null, "an announcement needs an id");
assert.strictEqual(parseStudioPromo({ studioPromo: { enabled: true, id: 0 } }), null);
assert.strictEqual(parseStudioPromo({ studioPromo: { enabled: true, id: 1.5 } }), null);
assert.strictEqual(parseStudioPromo({ studioPromo: { enabled: true, id: "1" } }), null);
assert.strictEqual(parseStudioPromo("<html>404</html>"), null, "a page that is not the file");
assert.strictEqual(parseStudioPromo(null), null);
assert.strictEqual(parseStudioPromo([]), null);

const promo = { id: 1 };
const now = 1000000;

// Shown once per announcement
assert.strictEqual(shouldShowStudioPromo({ promo, record: undefined, off: undefined, now }), true, "never answered");
assert.strictEqual(shouldShowStudioPromo({ promo: null, record: undefined, off: undefined, now }), false, "switched off");
assert.strictEqual(shouldShowStudioPromo({ promo, record: undefined, off: true, now }), false, "Don't show again");
assert.strictEqual(shouldShowStudioPromo({ promo, record: { id: 1, remindAt: null }, now }), false, "answered");
assert.strictEqual(shouldShowStudioPromo({ promo: { id: 2 }, record: { id: 1, remindAt: null }, now }), true, "a new announcement");
assert.strictEqual(shouldShowStudioPromo({ promo, record: "garbage", now }), true, "an unreadable answer counts as none");

// "Later" asks again once, a week on
const later = closeStudioPromo({ promo, record: undefined, later: true, now });
assert.deepStrictEqual(later, { id: 1, remindAt: now + STUDIO_PROMO_REMIND_MS });
assert.strictEqual(shouldShowStudioPromo({ promo, record: later, now: now + 1000 }), false, "not the next day");
assert.strictEqual(shouldShowStudioPromo({ promo, record: later, now: now + STUDIO_PROMO_REMIND_MS }), true, "a week later");
const laterAgain = closeStudioPromo({ promo, record: later, later: true, now: now + STUDIO_PROMO_REMIND_MS });
assert.deepStrictEqual(laterAgain, { id: 1, remindAt: null }, "the second Later ends it");
assert.strictEqual(shouldShowStudioPromo({ promo, record: laterAgain, now: now + 10 * STUDIO_PROMO_REMIND_MS }), false);

// Opening Studio ends it at once
assert.deepStrictEqual(closeStudioPromo({ promo, record: undefined, later: false, now }), { id: 1, remindAt: null });
// A later answered after an older announcement starts afresh
assert.deepStrictEqual(
  closeStudioPromo({ promo: { id: 2 }, record: { id: 1, remindAt: null }, later: true, now }),
  { id: 2, remindAt: now + STUDIO_PROMO_REMIND_MS }
);

console.log("Studio promo tests passed");

const { studioPromoDelay, waitForStudioPromo } = require("./helpers/loadAppModule")()("app_src/studioPromoStartup.js");
assert.strictEqual(studioPromoDelay(false, true), 30000, "a new profile has not seen What's New yet");
assert.strictEqual(studioPromoDelay(false, false), 30000);
assert.strictEqual(studioPromoDelay(true, true), null, "skip the whole What's New session");
assert.strictEqual(studioPromoDelay(true, false), 5000, "including the second launch");
assert.strictEqual(studioPromoDelay(true, false, true), null, "opted out");
assert.strictEqual(studioPromoDelay(false, true, true), null, "opted out on another profile");

const campaign = (enabled, id = 2) => parseStudioPromo({ studioPromo: {
  enabled: true, id: 1, experiment: { enabled, id },
} });
assert.deepStrictEqual(campaign(false), { id: 1 });
assert.deepStrictEqual(campaign(true), { id: 2, experiment: true });
assert.strictEqual(campaign(true, 1), null);
assert.strictEqual(campaign(true, "2"), null);
const { assignStudioPromo } = loaded.exports;
const b = assignStudioPromo(campaign(true), null, () => 0.4999);
assert.strictEqual(b.variant, "B");
assert.deepStrictEqual(assignStudioPromo(campaign(true), b, () => 0.9), b);
assert.strictEqual(assignStudioPromo(campaign(true, 3), b, () => 0.5).variant, "D");

// The same mirrored file is shared by every profile in one installation.
const requests = [];
const disk = {};
global.window = {
  SystemPath: { EXTENSION: "extension" },
  CSInterface: class { getSystemPath() { return "/plugin"; } },
  cep: { fs: {
    readFile: (name) => name in disk ? { err: 0, data: disk[name] } : { err: 2 },
    writeFile(name, value) { disk[name] = value; return { err: 0 }; },
  } },
};
const load = require("./helpers/loadAppModule")({
  "./network": { fetchBody(url, settings) {
    assert.strictEqual(url, "https://stats.teamscanr.fr/studio-promo");
    assert.strictEqual(settings.method, "POST");
    requests.push(JSON.parse(settings.body));
    return Promise.resolve("");
  } },
});
const { prepareStudioExperiment, reportStudioPromo, discoverStudio, hasDiscoveredStudio } = load("app_src/studioPromoExperiment.js");
assert.strictEqual(hasDiscoveredStudio(), false);
assert.deepStrictEqual(discoverStudio(), { manual: true, variant: "D" });
assert.strictEqual(hasDiscoveredStudio(), true);
const first = prepareStudioExperiment(campaign(true));
assert.deepStrictEqual(prepareStudioExperiment(campaign(true)), first);
assert.strictEqual(requests.length, 0);
reportStudioPromo(first, "view");
reportStudioPromo(first, "close");
assert.deepStrictEqual(discoverStudio(), { manual: true, variant: first.variant });
assert.strictEqual(prepareStudioExperiment(campaign(true)), null);
const afterWeek = Date.now() + STUDIO_PROMO_REMIND_MS;
const reminder = prepareStudioExperiment(campaign(true), afterWeek);
assert.strictEqual(reminder.variant, first.variant);
assert.strictEqual(reminder.token, first.token);
reportStudioPromo(reminder, "view");
reportStudioPromo(reminder, "download");
assert.strictEqual(prepareStudioExperiment(campaign(true), afterWeek * 2), null);
assert.deepStrictEqual(requests, ["view", "close", "view", "download"].map((action, i) => ({
  campaign: 2, variant: first.variant, token: first.token, round: i < 2 ? 1 : 2, action,
})));
reportStudioPromo(prepareStudioExperiment(campaign(true, 3)), "later", true);
assert.strictEqual(hasDiscoveredStudio(), true, "the dot stays dismissed across campaigns");
assert.ok(discoverStudio().manual, "the footer still works after opting out");
assert.strictEqual(prepareStudioExperiment(campaign(true, 4)), null);
delete global.window;

// Exercise the actual buttons and preview mode without sending network requests.
const React = require("react");
const locale = Object.fromEntries(fs.readFileSync(path.join(rootDir, "locale/messages.properties"), "utf8")
  .split(/\r?\n/).filter(line => line.includes("=")).map(line => line.split("=")));
for (const mode of ["B", "D", "manual"]) {
  const manual = mode === "manual";
  const variant = manual ? "D" : mode;
  const events = [];
  const opened = [];
  const test = mode === "D";
  const modalData = { variant, test, manual, experiment: test || manual ? undefined : first };
  const ui = require("./helpers/loadAppModule")({
    "./studioPromo.scss": {}, "../../assets/typer-studio-preview.jpg": "", "../../assets/typer-logo-64.png": "",
    "../../context": { useContext: () => ({ state: { modalData }, dispatch: () => {} }) },
    "../../utils": { locale, openUrl: url => opened.push(url) },
    "../../openInStudio": { studioDownloadUrl: () => "installer" },
    "../../modalClose": { useModalClose() {} },
    "../../studioPromoExperiment": { reportStudioPromo: (_, action) => events.push(action) },
    react: { ...React, useEffect: fn => fn(), useState: initial => [initial], useRef: current => ({ current }) },
  });
  const modal = ui("app_src/components/modal/studioPromo.jsx").default;
  global.document = { addEventListener() {}, removeEventListener() {} };
  const tree = modal.type();
  const html = require("react-dom/server").renderToStaticMarkup(tree);
  assert.ok(html.includes(locale["studioPromoHeadline" + variant]));
  assert.ok(html.includes(locale["studioPromoPitch" + variant]));
  assert.strictEqual(html.includes("studio-promo-challenge"), variant === "D");
  assert.ok(html.includes("<span>Linux</span>"), "Studio lists Linux in variant " + variant);
  assert.strictEqual(html.includes("studio-promo-footer"), !manual);
  const actions = tree.props.children.find(child => child && child.props.className.includes("studio-promo-actions"));
  const [primary, secondary] = actions.props.children;
  assert.ok(primary.props.className.includes("--cta"));
  assert.ok(primary.props.children.includes("Download for free"));
  assert.ok(secondary.props.children.includes("Try it online"));
  const button = test ? secondary : primary;
  button.props.onClick();
  button.props.onClick();
  assert.deepStrictEqual(opened, [test ? loaded.exports.STUDIO_WEB_URL : "installer"]);
  assert.deepStrictEqual(events, test || manual ? [] : ["view", "download"]);
  delete global.document;
}
console.log("Studio B/D campaign tests passed");

// Count only uninterrupted visible time, including when a slow campaign
// request finishes after the timer or after another modal has opened.
(async () => {
  const originalTimers = { setTimeout, clearTimeout };
  let visibility, timer;
  const views = [];
  const show = data => views.push(data);
  global.document = {
    hidden: true,
    addEventListener(name, fn) { assert.strictEqual(name, "visibilitychange"); visibility = fn; },
    removeEventListener(name, fn) { assert.strictEqual(fn, visibility); visibility = null; },
  };
  global.setTimeout = (fn, delay) => (timer = { fn, delay });
  global.clearTimeout = id => { if (id === timer) timer = null; };
  try {
    const startup = { delay: studioPromoDelay(false, true), data: Promise.resolve(first) };
    waitForStudioPromo(startup, show);
    assert.ok(!timer);
    document.hidden = false;
    visibility();
    assert.strictEqual(timer.delay, 30000);
    document.hidden = true;
    visibility();
    assert.ok(!timer);
    document.hidden = false;
    visibility();
    assert.strictEqual(timer.delay, 30000);
    await timer.fn();
    assert.deepStrictEqual(views, [first]);
    assert.ok(!visibility);

    let resolve;
    const slow = { delay: studioPromoDelay(true, false), data: new Promise(done => { resolve = done; }) };
    const cancel = waitForStudioPromo(slow, show);
    assert.strictEqual(timer.delay, 5000);
    const pending = timer.fn();
    cancel();
    resolve(reminder);
    await pending;
    assert.deepStrictEqual(views, [first], "another modal cancelled the pending display");
    assert.ok(!timer && !visibility);

    waitForStudioPromo(slow, show);
    await timer.fn();
    assert.deepStrictEqual(views, [first, reminder]);
    waitForStudioPromo({ delay: 5000, data: Promise.resolve(null) }, show);
    await timer.fn();
    assert.strictEqual(views.length, 2, "no active campaign");
    assert.ok(!timer && !visibility);
  } finally {
    Object.assign(global, originalTimers);
    delete global.document;
  }
  console.log("Studio promo countdown tests passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
