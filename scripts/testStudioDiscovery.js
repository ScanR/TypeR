const assert = require("assert");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const loadAppModule = require("./helpers/loadAppModule");

// Mount the button with a small hook store so the async installation check
// can resolve, then click the same control and inspect the next render.
const mountButton = async (installed, discovered) => {
  const events = [];
  const hooks = [];
  let cursor = 0;
  let mount;
  const load = loadAppModule({
    react: {
      ...React,
      useState(initial) {
        const i = cursor++;
        if (!(i in hooks)) hooks[i] = typeof initial === "function" ? initial() : initial;
        return [hooks[i], next => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
      },
      useRef: current => ({ current }),
      useEffect: fn => { mount = fn; },
      useCallback: fn => fn,
    },
    "../../utils": { locale: {}, readStorage() {} },
    "../../context": { useContext: () => ({ getState: () => ({}), dispatch: event => events.push(event) }) },
    "../../assets/typer-studio-icon.png": "logo.png",
    "../../studioPromoExperiment": {
      hasDiscoveredStudio: () => discovered,
      discoverStudio: () => ({ manual: true, variant: "B" }),
    },
    "../../openInStudio": {
      isStudioInstalled: async () => installed,
      listStudioDocuments: async () => [{ id: 1 }],
      saveForStudio: async () => ["page.psd"],
      writeStudioRequest: async files => events.push(files),
      launchStudio: async () => events.push("launch"),
    },
  });
  const button = load("app_src/components/footer/openInStudio.jsx").default;
  const render = () => {
    cursor = 0;
    return button.type().props.children[0];
  };
  render();
  mount();
  await Promise.resolve();
  return { events, render };
};

(async () => {
  const discovery = await mountButton(false, false);
  const button = discovery.render();
  const html = renderToStaticMarkup(button);
  assert.strictEqual(button.props.title, "Discover TypeR Studio");
  assert.ok(html.includes("Discover Studio") && html.includes("logo.png") && html.includes("footer-discover-dot"));
  await button.props.onClick();
  assert.deepStrictEqual(discovery.events, [{ type: "setModal", modal: "studioPromo", data: { manual: true, variant: "B" } }]);
  assert.ok(!renderToStaticMarkup(discovery.render()).includes("footer-discover-dot"));
  const reopened = await mountButton(false, true);
  assert.ok(!renderToStaticMarkup(reopened.render()).includes("footer-discover-dot"));
  const installed = await mountButton(true, false);
  const open = installed.render();
  assert.strictEqual(open.props.title, "Open in TypeR Studio");
  assert.ok(!renderToStaticMarkup(open).includes("footer-discover"));
  await open.props.onClick();
  assert.deepStrictEqual(installed.events.slice(0, 2), [["page.psd"], "launch"]);
  console.log("Studio discovery and document transfer passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
