import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as vm from 'vm';
import { fileURLToPath } from 'url';

// WebviewAssets imports vscode for its Uri helpers; only its static module list
// is read here, so an empty stub is enough to let it load.
vi.mock('vscode', () => ({}));

import { WebviewAssets } from './WebviewAssets';

// Locks the contract between the webview's two message buses. The host reply
// `listChatModelsResult` has consumers on BOTH — the SOQL AI panel subscribes
// via __onMessage (module bus) while Ask AI, Debug Logs and the YAML script form
// use __registerFeature({onMessage}) (feature bus). main.js used to `return` as
// soon as the module bus matched, which silently starved every feature-side
// consumer and left their model pickers empty.
//
// The real media/*.js files are evaluated here rather than mocked, so the test
// exercises the shipped registry. They are plain <script> IIFEs (no exports, and
// outside every tsconfig), hence the vm sandbox instead of an import.

const mediaPath = (relPath: string) =>
  fileURLToPath(new URL(`../../media/${relPath}`, import.meta.url));

/**
 * A DOM element that accepts any write and turns any unknown method into a
 * no-op — org-lifecycle.js only paints the header, which isn't under test.
 */
function inertElement(): any {
  const target: Record<string | symbol, unknown> = {
    style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    dataset: {},
  };
  return new Proxy(target, {
    get: (t, prop) => (prop in t ? t[prop] : () => {}),
    set: (t, prop, value) => {
      t[prop] = value;
      return true;
    },
  });
}

interface Bootstrap {
  win: Record<string, any>;
  dispatch: (message: unknown) => void;
  postMessage: ReturnType<typeof vi.fn>;
}

/**
 * Load ipc.js then main.js into one context, the order webviews/main.html uses.
 * Each call gets a fresh window: ipc.js defines __vscode as non-configurable,
 * so a second evaluation against the same object would throw.
 */
function loadWebviewBootstrap({ withOrgLifecycle = false } = {}): Bootstrap {
  const listeners: Array<(event: { data: unknown }) => void> = [];
  const win: Record<string, any> = {
    addEventListener: (type: string, handler: (event: { data: unknown }) => void) => {
      if (type === 'message') listeners.push(handler);
    },
    __escapeHtml: (s: string) => s,
  };
  const postMessage = vi.fn();
  const sandbox = {
    window: win,
    document: { getElementById: () => inertElement() },
    acquireVsCodeApi: () => ({ postMessage }),
    console: { error: vi.fn(), log: vi.fn() },
  };

  vm.runInNewContext(fs.readFileSync(mediaPath('modules/ipc.js'), 'utf8'), sandbox);
  if (withOrgLifecycle) {
    vm.runInNewContext(fs.readFileSync(mediaPath('modules/org-lifecycle.js'), 'utf8'), sandbox);
  }
  vm.runInNewContext(fs.readFileSync(mediaPath('main.js'), 'utf8'), sandbox);

  return {
    win,
    dispatch: (message: unknown) => listeners.forEach((l) => l({ data: message })),
    postMessage,
  };
}

describe('webview message bus', () => {
  it('delivers a message to the module bus AND the feature bus', () => {
    // The regression: with the old early return, moduleHandler firing meant
    // featureHandler never did.
    const { win, dispatch } = loadWebviewBootstrap();
    const moduleHandler = vi.fn();
    const featureHandler = vi.fn();
    win.__onMessage('listChatModelsResult', moduleHandler);
    win.__registerFeature('ask-ai', { onMessage: featureHandler });

    const message = { type: 'listChatModelsResult', data: { models: [] } };
    dispatch(message);

    expect(moduleHandler).toHaveBeenCalledTimes(1);
    expect(featureHandler).toHaveBeenCalledTimes(1);
    expect(featureHandler).toHaveBeenCalledWith(message);
  });

  it('fans a shared streaming chunk out to every registered consumer', () => {
    // scriptLogChunk is the other type with consumers on both buses; each one
    // filters by its own opId.
    const { win, dispatch } = loadWebviewBootstrap();
    const soqlPanel = vi.fn();
    const askAi = vi.fn();
    const debugLogs = vi.fn();
    win.__onMessage('scriptLogChunk', soqlPanel);
    win.__registerFeature('ask-ai', { onMessage: askAi });
    win.__registerFeature('debug-logs', { onMessage: debugLogs });

    dispatch({ type: 'scriptLogChunk', data: { opId: 'op-1', chunk: 'hello' } });

    expect(soqlPanel).toHaveBeenCalledTimes(1);
    expect(askAi).toHaveBeenCalledTimes(1);
    expect(debugLogs).toHaveBeenCalledTimes(1);
  });

  it('still reaches features when no module handler is registered for the type', () => {
    const { win, dispatch } = loadWebviewBootstrap();
    const featureHandler = vi.fn();
    win.__registerFeature('ask-ai', { onMessage: featureHandler });

    dispatch({ type: 'askAiAnswer', data: {} });

    expect(featureHandler).toHaveBeenCalledTimes(1);
  });

  it('still reaches module handlers when no feature is registered', () => {
    const { win, dispatch } = loadWebviewBootstrap();
    const moduleHandler = vi.fn();
    win.__onMessage('queryResult', moduleHandler);

    dispatch({ type: 'queryResult', data: {} });

    expect(moduleHandler).toHaveBeenCalledTimes(1);
  });

  it('drops a message belonging to a cancelled operation before either bus runs', () => {
    const { win, dispatch } = loadWebviewBootstrap();
    const moduleHandler = vi.fn();
    const featureHandler = vi.fn();
    win.__onMessage('scriptLogChunk', moduleHandler);
    win.__registerFeature('ask-ai', { onMessage: featureHandler });
    win.__isOpCancelled = vi.fn(() => true);
    win.__clearCancelledOp = vi.fn();

    dispatch({ type: 'scriptLogChunk', opId: 'op-9', data: {} });

    expect(moduleHandler).not.toHaveBeenCalled();
    expect(featureHandler).not.toHaveBeenCalled();
    expect(win.__clearCancelledOp).toHaveBeenCalledWith('op-9');
  });

  it('tolerates a feature registered without an onMessage handler', () => {
    const { win, dispatch } = loadWebviewBootstrap();
    const featureHandler = vi.fn();
    win.__registerFeature('no-handler', { onOrgConnected: () => {} });
    win.__registerFeature('ask-ai', { onMessage: featureHandler });

    expect(() => dispatch({ type: 'askAiAnswer', data: {} })).not.toThrow();
    expect(featureHandler).toHaveBeenCalledTimes(1);
  });

  it('isolates a throwing feature handler so later features still receive the message', () => {
    const { win, dispatch } = loadWebviewBootstrap();
    const throwing = vi.fn(() => {
      throw new Error('handler blew up');
    });
    const later = vi.fn();
    win.__registerFeature('throwing', { onMessage: throwing });
    win.__registerFeature('later', { onMessage: later });

    expect(() => dispatch({ type: 'askAiAnswer', data: {} })).not.toThrow();
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('isolates a throwing module handler from its siblings on the same type', () => {
    const { win, dispatch } = loadWebviewBootstrap();
    const throwing = vi.fn(() => {
      throw new Error('handler blew up');
    });
    const sibling = vi.fn();
    win.__onMessage('orgConnected', throwing);
    win.__onMessage('orgConnected', sibling);

    expect(() => dispatch({ type: 'orgConnected', data: {} })).not.toThrow();
    expect(sibling).toHaveBeenCalledTimes(1);
  });

  it('signals readiness to the host once at load', () => {
    const { postMessage } = loadWebviewBootstrap();
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ type: 'ready' });
  });

  describe('org connection edges (org-lifecycle.js)', () => {
    // The host re-sends `orgConnected` on every panel refocus to refresh the
    // header. Before the epoch gate, each re-send reached every feature's
    // onOrgConnected and wiped its state — the Ask AI chat vanished on a mere
    // tab switch.
    const connected = (connectionEpoch: number) => ({
      type: 'orgConnected',
      data: { username: 'me@example.com', connectionEpoch },
    });

    function setup() {
      const bus = loadWebviewBootstrap({ withOrgLifecycle: true });
      const onOrgConnected = vi.fn();
      const onOrgDisconnected = vi.fn();
      bus.win.__registerFeature('probe', { onOrgConnected, onOrgDisconnected });
      return { ...bus, onOrgConnected, onOrgDisconnected };
    }

    it('fires onOrgConnected once for a refocus re-send of the same connection', () => {
      const { win, dispatch, onOrgConnected } = setup();

      dispatch(connected(1));
      dispatch(connected(1));

      expect(onOrgConnected).toHaveBeenCalledTimes(1);
      // The header still refreshes on the re-send.
      expect(win.__orgConnected).toBe(true);
    });

    it('fires again for a new connection, even to the same org', () => {
      const { dispatch, onOrgConnected } = setup();

      dispatch(connected(1));
      dispatch(connected(2));

      expect(onOrgConnected).toHaveBeenCalledTimes(2);
    });

    it('fires again after a disconnect, whatever the epoch', () => {
      const { dispatch, onOrgConnected, onOrgDisconnected } = setup();

      dispatch(connected(1));
      dispatch({ type: 'orgDisconnected' });
      dispatch(connected(1));

      expect(onOrgDisconnected).toHaveBeenCalledTimes(1);
      expect(onOrgConnected).toHaveBeenCalledTimes(2);
    });

    describe('late registration catch-up', () => {
      // Feature scripts are `defer`, so the host's reply to `ready` can land
      // before they register. Without the catch-up they never heard about the
      // connection, and the epoch gate blocked every later re-send — the
      // Scripts list stayed empty until Refresh.
      const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

      it('fires onOrgConnected once, with the org, for a feature registering after the connect', async () => {
        const { win, dispatch } = loadWebviewBootstrap({ withOrgLifecycle: true });
        dispatch(connected(1));

        const onOrgConnected = vi.fn();
        win.__registerFeature('late', { onOrgConnected });
        // Deferred, so the rest of the feature script runs first.
        expect(onOrgConnected).not.toHaveBeenCalled();
        await flushMicrotasks();

        expect(onOrgConnected).toHaveBeenCalledTimes(1);
        expect(onOrgConnected).toHaveBeenCalledWith(
          expect.objectContaining({ username: 'me@example.com', connectionEpoch: 1 }),
        );

        // A refocus re-send of the same connection still does not repeat it.
        dispatch(connected(1));
        expect(onOrgConnected).toHaveBeenCalledTimes(1);
      });

      it('does not add a call for a feature registered before the connect', async () => {
        const { dispatch, onOrgConnected } = setup();
        await flushMicrotasks();
        dispatch(connected(1));
        await flushMicrotasks();

        expect(onOrgConnected).toHaveBeenCalledTimes(1);
      });

      it('does not fire for a feature registering while disconnected', async () => {
        const { win, dispatch } = loadWebviewBootstrap({ withOrgLifecycle: true });
        dispatch(connected(1));
        dispatch({ type: 'orgDisconnected' });

        const onOrgConnected = vi.fn();
        win.__registerFeature('late', { onOrgConnected });
        await flushMicrotasks();

        expect(onOrgConnected).not.toHaveBeenCalled();
      });

      it('isolates a throwing catch-up hook', async () => {
        const { win, dispatch } = loadWebviewBootstrap({ withOrgLifecycle: true });
        dispatch(connected(1));

        const throwing = vi.fn(() => {
          throw new Error('hook blew up');
        });
        const later = vi.fn();
        win.__registerFeature('throwing', { onOrgConnected: throwing });
        win.__registerFeature('later', { onOrgConnected: later });
        await flushMicrotasks();

        expect(throwing).toHaveBeenCalledTimes(1);
        expect(later).toHaveBeenCalledTimes(1);
      });
    });
  });

  it('loads ipc.js first, since every other module depends on its globals', () => {
    // Guarded only by a comment in WebviewAssets until now.
    expect(WebviewAssets.WEBVIEW_MODULES[0]).toBe('media/modules/ipc.js');
  });
});
