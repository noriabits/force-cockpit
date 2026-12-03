// @ts-check
// IPC primitives shared by all webview modules and feature scripts.
//   - win.__vscode          : VSCode webview API (single instance)
//   - win.__escapeHtml      : HTML escaper returning '' for null/undefined
//   - win.__registerFeature : feature scripts call this with { onOrgConnected, onOrgDisconnected, onMessage };
//                             a feature registering after the org connected gets onOrgConnected once, late
//   - win.__featureHandlers : map of { [featureId]: handler }
//   - win.__onMessage       : modules register typed handlers via __onMessage(type, handler)
//   - win.__dispatchMessage : main.js calls this to route a message to registered handlers
// Load order: must be the FIRST webview module — everything else depends on these globals.

(function () {
  const win = /** @type {any} */ (window);

  // @ts-ignore — acquireVsCodeApi is injected by the VSCode webview runtime
  const vscode = acquireVsCodeApi();
  Object.defineProperty(window, '__vscode', { value: vscode, writable: false });

  win.__escapeHtml = function (/** @type {unknown} */ str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  };

  win.__featureHandlers = {};
  win.__registerFeature = function (/** @type {string} */ id, /** @type {any} */ handler) {
    win.__featureHandlers[id] = handler;

    // Catch-up for a feature that registers after the org is already connected.
    // main.js posts `ready` synchronously, but feature scripts are `defer` and
    // plugin scripts are modules, so they run later. With org details cached,
    // the host's `orgConnected` reply can arrive before they register. The
    // broadcast in org-lifecycle.js then misses them, and its epoch gate blocks
    // every refocus re-send, so the feature never loads its org data (e.g. the
    // Scripts list stayed empty until Refresh). `__orgConnected` is only true
    // once that broadcast has run, so this fires exactly when it was missed.
    //
    // Deferred to a microtask: a feature may register before the rest of its
    // script has run (and declared what its hook uses). A microtask still runs
    // before the next message event, so a real `orgConnected` cannot double it.
    if (!handler?.onOrgConnected) return;
    Promise.resolve().then(() => {
      if (!win.__orgConnected || win.__featureHandlers[id] !== handler) return;
      try {
        handler.onOrgConnected(win.__currentOrg);
      } catch (err) {
        console.error('[force-cockpit] feature onOrgConnected catch-up failed', id, err);
      }
    });
  };

  /** @type {Map<string, Set<(msg: any) => void>>} */
  const _messageHandlers = new Map();

  win.__onMessage = function (
    /** @type {string} */ type,
    /** @type {(msg: any) => void} */ handler,
  ) {
    let set = _messageHandlers.get(type);
    if (!set) {
      set = new Set();
      _messageHandlers.set(type, set);
    }
    set.add(handler);
  };

  /** @returns {boolean} true if at least one handler matched */
  win.__dispatchMessage = function (/** @type {any} */ message) {
    const handlers = _messageHandlers.get(message.type);
    if (!handlers) return false;
    // Isolated per handler: several modules subscribe to the same type, and one
    // of them throwing must not swallow the message for the rest.
    for (const h of handlers) {
      try {
        h(message);
      } catch (err) {
        console.error('[force-cockpit] module message handler failed', message.type, err);
      }
    }
    return true;
  };
})();
