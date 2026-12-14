import { registerHooks } from "node:module";

/**
 * Lightweight Node ESM hook allowing Node-hosted UI regression tests (`tsx --test`)
 * to import production React components that use CSS Modules (*.module.css) or global CSS.
 */
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        shortCircuit: true,
        source: "export default new Proxy({}, { get: (_t, prop) => String(prop) });",
      };
    }
    return nextLoad(url, context);
  },
});
