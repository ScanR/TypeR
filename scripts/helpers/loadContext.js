const createLoader = require('./loadAppModule');
module.exports = (data = {}, stubs = {}) => {
  const writes = [];
  const load = createLoader({
    './utils': { locale: {}, readStorage: () => ({ data }), writeToStorage: (...args) => { writes.push(args); return true; }, scrollToLine() {}, scrollToStyle() {}, nativeAlert() {} },
    './lib/themeManager': { applyThemeState() {} },
    './perfDebug': { perfMeasure: (a, b, fn) => fn() },
    './themePresets': { normalizeCustomThemes: x => x || [], normalizeEditorTheme: x => x || 'system', setCustomEditorThemes: x => x },
    './backgroundImage': { normalizeBackgroundImage: x => x || null },
    ...stubs,
  });
  const { baseReducer: reducer, initialState } = load('app_src/context.jsx', 'export { baseReducer, initialState };');
  return { reducer, initial: reducer(initialState, { type: 'init' }), writes };
};
