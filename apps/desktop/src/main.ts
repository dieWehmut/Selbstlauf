import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TITLE_BAR_OVERLAY,
  applyNavigationPolicy,
  createWindowOptions,
  type DesktopWindowOptions,
  type NavigationPolicyTarget,
} from './navigation.js';
import { DEFAULT_DESKTOP_LOCALE, nativeMessage, type DesktopLocale } from './locale.js';
import { buildApplicationMenu, RENDERER_COMMANDS, type RendererCommand } from './menu.js';
import {
  SHELL_CHANNELS,
  applyAsyncShellAction,
  applyShellAction,
  isAsyncShellAction,
  parseShellRequest,
  type ShellActionTarget,
  type WindowPreview,
  type WindowType,
} from './shell-actions.js';
import {
  readDesktopSettings,
  updateDesktopSettings,
  DEFAULT_DESKTOP_SETTINGS,
  type DesktopSettings,
} from './desktop-settings.js';
import { readStartupState, setStartupInstalled } from './startup-client.js';
import { installTray, showWindow, type TrayController, type TrayLike } from './tray.js';
import { createLifecycle } from './lifecycle.js';
import { openSessionTerminal, type TerminalResult, type TerminalSession } from './terminal.js';
import {
  captureSessionWindow,
  type PreviewSession,
  type PreviewSource,
} from './window-preview.js';
import {
  minimizeWindowAgain,
  resolveRestoreScriptPath,
  showWindowWithoutActivating,
} from './window-restore.js';
import { resolveInputScriptPath, typeIntoWindow, typingRefusal } from './window-input.js';
import {
  isWatchdogProcessAlive,
  readWatchdogRecord,
  resolveStateDirectory,
  waitForHealth,
  waitForLegacyHealth,
  watchdogOrigin,
} from './service.js';
import {
  assertBundledDistribution,
  resolveBundledDistribution,
  startBundledService,
  type BundledServiceHost,
  type StartBundledServiceOptions,
} from './service-host.js';

export type { DesktopWindowOptions } from './navigation.js';

export const DEFAULT_WINDOW = Object.freeze({
  title: 'Selbstlauf Console',
  width: 1440,
  height: 900,
});

export interface ResolvedTarget {
  readonly kind: 'service' | 'placeholder';
  readonly url: string;
  readonly pid: number | null;
}

export async function resolveDesktopTarget(
  environment: NodeJS.ProcessEnv = process.env,
  options: { readonly timeoutMs?: number; readonly intervalMs?: number } = {},
): Promise<ResolvedTarget> {
  const stateDirectory = resolveStateDirectory(environment);
  const record = await readWatchdogRecord(stateDirectory);
  if (record === null) {
    return { kind: 'placeholder', url: placeholderUrl(), pid: null };
  }
  const origin = watchdogOrigin(record.port);
  const healthy = record.token === null
    ? isWatchdogProcessAlive(record.pid) && await waitForLegacyHealth(origin, options)
    : await waitForHealth(origin, { ...options, token: record.token });
  if (!healthy) {
    return { kind: 'placeholder', url: placeholderUrl(), pid: null };
  }
  return { kind: 'service', url: origin, pid: record.pid };
}

export function placeholderUrl(): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(PLACEHOLDER_HTML)}`;
}

export interface NavigationPolicyTargetWithSend extends NavigationPolicyTarget {
  /** Deliver a named command to this webContents' renderer. */
  send?(channel: string, ...args: unknown[]): void;
}

export interface ElectronWindow {
  readonly webContents: NavigationPolicyTargetWithSend;
  loadURL(url: string): Promise<void>;
  on(event: 'closed', listener: () => void): void;
  on(event: 'close', listener: (event: { preventDefault(): void }) => void): void;
  once(event: 'ready-to-show', listener: () => void): void;
  show(): void;
  /** Present once the window can be hidden to the tray. */
  hide?(): void;
  focus?(): void;
  isMinimized?(): boolean;
  restore?(): void;
  isDestroyed?(): boolean;
  /** Electron exposes a getter and setter, rather than a toggle method. */
  isFullScreen?(): boolean;
  setFullScreen?(fullScreen: boolean): void;
  reload?(): void;
  destroy?(): void;
}

/**
 * The Electron pieces the desktop shell uses.
 *
 * Everything past `shell` is optional so existing test doubles that only model
 * `app`/`BrowserWindow`/`shell` keep type-checking, and so a missing member
 * degrades to "feature off" instead of a startup crash.
 */
export interface ElectronShell {
  readonly app: {
    whenReady(): Promise<void>;
    on(event: 'window-all-closed', listener: () => void): void;
    on(event: 'second-instance', listener: () => void): void;
    quit(): void;
    /** Electron's immediate exit; used when startup failed and the process must not linger. */
    exit?(status?: number): void;
    isPackaged?: boolean;
    requestSingleInstanceLock?(): boolean;
  };
  readonly BrowserWindow: new (options: DesktopWindowOptions) => ElectronWindow;
  readonly shell: { openExternal(url: string): Promise<void> };
  /** Optional so a stub without menus still satisfies the interface. */
  readonly Menu?: {
    setApplicationMenu(menu: unknown): void;
    buildFromTemplate(template: unknown[]): unknown;
  };
  readonly Tray?: new (icon: unknown) => TrayLike;
  readonly nativeImage?: { createFromPath(path: string): unknown };
  /**
   * The window capturer, used to preview the window a watched session runs in.
   *
   * Optional so a stub without it degrades to "preview unavailable" rather than crashing, the
   * same way the menu and tray members do.
   */
  readonly desktopCapturer?: {
    getSources(options: {
      types: readonly string[];
      thumbnailSize: { width: number; height: number };
      fetchWindowIcons?: boolean;
    }): Promise<readonly PreviewSource[]>;
  };
  readonly ipcMain?: {
    handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void;
    removeHandler?(channel: string): void;
  };
}

/** The window with the extra lifecycle members the shell drives. */
export interface ManagedWindow extends ElectronWindow {
  show(): void;
  hide(): void;
  focus(): void;
  isMinimized(): boolean;
  restore(): void;
  isDestroyed(): boolean;
  /** Repaints the native window-button strip; Electron-only, so optional here. */
  setTitleBarOverlay?(overlay: { color: string; symbolColor?: string; height?: number }): void;
}

export interface DesktopWindowRequest {
  readonly serviceOrigin: string;
  readonly preloadPath?: string;
  /** Branded window/taskbar icon; falls back to the Electron default when absent. */
  readonly iconPath?: string;
  readonly title?: string;
}

export interface WindowIconOptions {
  readonly appRoot: string;
  /** `process.resourcesPath` in a packaged build; absent in a checkout. */
  readonly resourcesPath?: string;
}

/**
 * Locate the branded icon.
 *
 * Electron only loads an icon from an absolute path, so both shipped layouts are
 * probed in order:
 *
 *  - `resources/build/icon.ico` — the packaged install (electron-builder copies
 *    it there as an extraResource).
 *  - `<appRoot>/build/icon.ico` — a repository checkout.
 *
 * The packaged path used to be missing from the build, which silently cost the
 * app both its taskbar icon and its tray: without a tray, closing the window
 * fell through to a real quit instead of hiding. A build without the asset still
 * opens its window; it just keeps Electron's default mark.
 */
export function resolveWindowIconPath(options: WindowIconOptions): string | undefined {
  const resourcesPath = options.resourcesPath;
  const candidates = [
    ...(resourcesPath === undefined || resourcesPath.trim().length === 0
      ? []
      : [resolve(resourcesPath, 'build', 'icon.ico')]),
    resolve(options.appRoot, 'build', 'icon.ico'),
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

/** Spreadable form so callers never build an `undefined` icon option. */
function windowIcon(appRoot: string, resourcesPath?: string): { readonly iconPath?: string } {
  const iconPath = resolveWindowIconPath({
    appRoot,
    ...(resourcesPath === undefined ? {} : { resourcesPath }),
  });
  return iconPath === undefined ? {} : { iconPath };
}

function openWindow(shell: ElectronShell, request: DesktopWindowRequest): ManagedWindow {
  const base = createWindowOptions({ serviceOrigin: request.serviceOrigin, ...(request.title === undefined ? {} : { title: request.title }) });
  const windowOptions: DesktopWindowOptions = {
    ...base,
    // `preload` belongs inside `webPreferences`; on the top level Electron ignores
    // it, the renderer gets no bridge, and every fire-and-forget call from the
    // renderer fails without a single log line.
    webPreferences: {
      ...base.webPreferences,
      ...(request.preloadPath === undefined ? {} : { preload: request.preloadPath }),
    },
    ...(request.iconPath === undefined ? {} : { icon: request.iconPath }),
  };
  const window = new shell.BrowserWindow(windowOptions) as ManagedWindow;
  applyNavigationPolicy({
    webContents: window.webContents,
    serviceOrigin: request.serviceOrigin,
    openExternal: (url) => {
      void shell.shell.openExternal(url);
    },
  });
  // A preload that throws takes the whole renderer bridge with it: the title-bar
  // colour report, the menu actions and the settings store all stop working, and
  // because every call is fire-and-forget the failure is otherwise completely
  // silent. Surface it on stderr so a broken bridge is diagnosable from a log.
  window.webContents.on?.('preload-error', (_event, preloadPath, error) => {
    process.stderr.write(
      `preload failed: ${preloadPath}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  });
  window.once('ready-to-show', () => window.show());
  return window;
}

/** A child window is another viewer of one owned PTY; closing it does not stop that process. */
export function createAgentWindowManager(shell: ElectronShell, request: DesktopWindowRequest & {
  readonly agents: () => Promise<readonly { id: string; title: string }[]>;
  readonly locale?: () => DesktopLocale;
}) {
  const windows = new Map<string, ManagedWindow>();
  const opening = new Map<string, Promise<void>>();
  const open = (sessionId: string): Promise<void> => {
    if (!/^agent-[0-9a-f-]{36}$/u.test(sessionId)) return Promise.reject(new TypeError(nativeMessage(request.locale?.() ?? DEFAULT_DESKTOP_LOCALE, 'agentInvalid')));
    const existing = windows.get(sessionId);
    if (existing !== undefined && !existing.isDestroyed()) { showWindow(existing); return Promise.resolve(); }
    const pending = opening.get(sessionId);
    if (pending !== undefined) return pending;
    const task = (async () => {
      const agent = (await request.agents()).find((entry) => entry.id === sessionId);
      if (agent === undefined) throw new Error(nativeMessage(request.locale?.() ?? DEFAULT_DESKTOP_LOCALE, 'agentClosed'));
      const child = openWindow(shell, { ...request, title: `${agent.title} — Selbstlauf` });
      windows.set(sessionId, child);
      child.on('closed', () => { if (windows.get(sessionId) === child) windows.delete(sessionId); });
      const url = new URL(request.serviceOrigin);
      url.searchParams.set('agent', sessionId);
      try { await child.loadURL(url.href); void verifyPreloadBridge(child); }
      catch (error) { windows.delete(sessionId); child.destroy?.(); throw error; }
    })();
    opening.set(sessionId, task);
    void task.finally(() => opening.delete(sessionId)).catch(() => undefined);
    return task;
  };
  return { open, all: () => [...windows.values()] as readonly ManagedWindow[] };
}

export interface MainWindowManagerOptions {
  /** Resolve the service origin for a recreated window; null until startup finishes. */
  readonly serviceOrigin: () => string | null;
  /** Build a fresh main window pointed at the given service origin. */
  readonly createWindow: (serviceOrigin: string) => ManagedWindow;
  /** Runs on every main window's close event (the hide-to-tray hook). */
  readonly onClose: (event: { preventDefault(): void }) => void;
}

export interface MainWindowManager {
  /** The live main window, or null before creation and after it closed. */
  current(): ManagedWindow | null;
  /** Track a window created by `hostAndLaunch`. */
  adopt(window: ManagedWindow): ManagedWindow;
  /** Return the live main window, recreating and loading it when gone. */
  ensure(): Promise<ManagedWindow>;
  /** Bring the main window to the foreground, recreating it when needed. */
  reveal(): Promise<void>;
}

/**
 * Track the main window across hide-to-tray and real closes.
 *
 * A closed window is dropped immediately: keeping the destroyed reference made
 * the tray's "打开主界面" and a second launch call `show()` on a dead Electron
 * object, which throws and left the app with no way back to its window. When no
 * live window exists, `ensure` builds a new one on the hosted service origin.
 */
export function createMainWindowManager(options: MainWindowManagerOptions): MainWindowManager {
  let window: ManagedWindow | null = null;
  let pending: { readonly window: ManagedWindow; readonly ready: Promise<ManagedWindow> } | null = null;
  const wire = (opened: ManagedWindow): ManagedWindow => {
    window = opened;
    opened.on('close', (event) => options.onClose(event));
    opened.on('closed', () => {
      if (window === opened) window = null;
      if (pending?.window === opened) pending = null;
    });
    return opened;
  };
  const ensure = async (): Promise<ManagedWindow> => {
    const current = window;
    if (current !== null && current.isDestroyed() !== true) {
      // A recreation already in flight must settle before callers send renderer commands.
      if (pending !== null && pending.window === current) return pending.ready;
      return current;
    }
    const origin = options.serviceOrigin();
    if (origin === null) throw new Error('the main window cannot reopen before the service origin is known');
    const opened = wire(options.createWindow(origin));
    const ready = (async (): Promise<ManagedWindow> => {
      try {
        await opened.loadURL(origin);
        await verifyPreloadBridge(opened);
        if (pending?.window === opened) pending = null;
        return opened;
      } catch (error) {
        process.stderr.write(`main window reload failed: ${error instanceof Error ? error.message : String(error)}\n`);
        if (window === opened) window = null;
        if (pending?.window === opened) pending = null;
        if (opened.isDestroyed() !== true) opened.destroy?.();
        throw error;
      }
    })();
    pending = { window: opened, ready };
    // Callers that fire-and-forget still get the failure reported, without an unhandled rejection.
    void ready.catch(() => undefined);
    return ready;
  };
  const reveal = async (): Promise<void> => {
    try {
      showWindow(await ensure());
    } catch (error) {
      process.stderr.write(`main window reveal failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  };
  return {
    current: () => window,
    adopt: wire,
    ensure,
    reveal,
  };
}

export async function launchDesktop(
  shell: ElectronShell,
  environment: NodeJS.ProcessEnv = process.env,
  options: { readonly appRoot?: string; readonly resourcesPath?: string } = {},
): Promise<ResolvedTarget> {
  await shell.app.whenReady();
  const target = await resolveDesktopTarget(environment);
  const window = openWindow(shell, {
    serviceOrigin: target.url,
    ...(options.appRoot === undefined ? {} : windowIcon(options.appRoot, options.resourcesPath)),
  });
  await window.loadURL(target.url);
  window.on('closed', () => undefined);
  return target;
}

export interface DesktopHostOptions {
  readonly appRoot: string;
  readonly resourcesPath?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly preloadPath?: string;
  /** Test seam: replace the bundled service launcher. */
  readonly startService?: (options: StartBundledServiceOptions) => Promise<BundledServiceHost>;
  /** Retain the service handle before loading the window can fail. */
  readonly onHost?: (host: BundledServiceHost) => void;
  /** Called with the window as soon as it exists, before it is loaded. */
  readonly attach?: (window: ManagedWindow) => void;
}

export interface HostedDesktop {
  readonly target: ResolvedTarget;
  readonly host: BundledServiceHost | null;
  /** The opened window; present for every path that actually opened one. */
  readonly window?: ManagedWindow;
}

/** Start the bundled service (when its artifacts exist) and open the window on it. */
export async function hostAndLaunch(
  shell: ElectronShell,
  options: DesktopHostOptions,
): Promise<HostedDesktop> {
  const environment = options.environment ?? process.env;
  const distribution = resolveBundledDistribution({
    appRoot: options.appRoot,
    resourcesPath: options.resourcesPath,
  });
  assertBundledDistribution(distribution);
  await shell.app.whenReady();
  const startService = options.startService ?? startBundledService;
  const host = await startService({ appRoot: options.appRoot, resourcesPath: options.resourcesPath, environment });
  options.onHost?.(host);
  const target: ResolvedTarget = { kind: 'service', url: host.origin, pid: host.pid };
  const window = openWindow(shell, {
    serviceOrigin: target.url,
    ...(options.preloadPath === undefined ? {} : { preloadPath: options.preloadPath }),
    ...windowIcon(options.appRoot, options.resourcesPath),
  });
  options.attach?.(window);
  await window.loadURL(target.url);
  window.on('closed', () => undefined);
  return { target, host, window };
}

/**
 * Install the application menu.
 *
 * A no-op when the shell has no `Menu`, so a stub (or a platform without a menu
 * bar) simply skips it instead of failing to start.
 */
export function installApplicationMenu(
  shell: ElectronShell,
  actions: {
    readonly send: (command: RendererCommand, section?: string) => void;
    readonly hide: () => void;
    readonly openExternal: (url: string) => void;
  },
  locale: DesktopLocale = DEFAULT_DESKTOP_LOCALE,
): unknown {
  if (shell.Menu === undefined) return null;
  const template = buildApplicationMenu({
    send: actions.send,
    hide: actions.hide,
    openExternal: actions.openExternal,
  }, locale);
  const menu = shell.Menu.buildFromTemplate(template as unknown[]);
  shell.Menu.setApplicationMenu(menu);
  return menu;
}

/** Register the renderer-facing shell actions exactly once. */
export function registerShellHandlers(
  shell: ElectronShell,
  context: {
    readonly window: () => ManagedWindow | null;
    readonly windowForEvent?: (event: unknown) => ManagedWindow | null;
    readonly quit: () => void;
    readonly openExternal: (url: string) => Promise<void> | void;
    readonly settings: () => Promise<DesktopSettings>;
    readonly saveSettings: (patch: unknown) => Promise<DesktopSettings>;
    readonly settingsChanged?: (settings: DesktopSettings) => void;
    readonly locale?: () => DesktopLocale;
    readonly openTerminal?: (sessionId: string) => Promise<TerminalResult>;
    /** Repaint the native window-button strip; optional so stubs keep working. */
    readonly setTitleBarOverlay?: (colors: { color: string; symbolColor?: string }, requester?: ManagedWindow | null) => void;
    /** Capture a preview of a watched session's window; optional so stubs keep working. */
    readonly previewWindow?: (sessionId: string) => Promise<WindowPreview> | WindowPreview;
    /** Type a line into a watched session's window; optional so stubs keep working. */
    readonly typeIntoWindow?: (sessionId: string, text: string, submit: boolean) => Promise<WindowType> | WindowType;
    readonly openAgentWindow?: (sessionId: string) => Promise<void>;
  },
): boolean {
  const t = (key: Parameters<typeof nativeMessage>[1]) => nativeMessage(context.locale?.() ?? DEFAULT_DESKTOP_LOCALE, key);
  const ipcMain = shell.ipcMain;
  if (ipcMain === undefined) return false;
  ipcMain.handle(SHELL_CHANNELS.invoke, (event, payload: unknown) => {
    const requester = context.windowForEvent === undefined ? context.window() : context.windowForEvent(event);
    const overlay = context.setTitleBarOverlay === undefined ? undefined
      : (colors: { color: string; symbolColor?: string }) => context.setTitleBarOverlay!(colors, requester);
    const request = parseShellRequest(payload);
    // The capture is the one action that must await, so it goes through the async dispatcher.
    // A rejected request resolves to an `unsupported` outcome rather than throwing across IPC,
    // where the renderer would only see an opaque "Error invoking remote method".
    if (isAsyncShellAction(request.action)) {
      return applyAsyncShellAction(
        {
          window: { reload: () => undefined },
          locale: context.locale?.() ?? DEFAULT_DESKTOP_LOCALE,
          quit: context.quit,
          openExternal: context.openExternal,
          ...(context.previewWindow === undefined ? {} : { previewWindow: context.previewWindow }),
          ...(context.typeIntoWindow === undefined ? {} : { typeIntoWindow: context.typeIntoWindow }),
        },
        request,
      );
    }
    // Repainting the native strip must work before the window is usable: the
    // renderer reports its title-bar colour as soon as it paints, which can land
    // while the window is still being wired up. Every other action needs a live
    // window, so it keeps the guard.
    if (request.action === 'setTitleBarOverlay') {
      applyShellAction(
        {
          window: { reload: () => undefined },
          quit: context.quit,
          openExternal: context.openExternal,
          ...(overlay === undefined
            ? {}
            : { setTitleBarOverlay: overlay }),
        },
        request,
      );
      return null;
    }
    const window = requester;
    if (window === null) return null;
    applyShellAction(
      {
        window: {
          reload: () => window.reload?.(),
          toggleFullScreen: () => window.setFullScreen?.(!(window.isFullScreen?.() ?? false)),
          // Electron stores its methods on the prototype. Spreading this object
          // loses editing/zoom methods, and detaching them also loses their receiver.
          webContents: window.webContents as NonNullable<ShellActionTarget['webContents']>,
        },
        quit: context.quit,
        openExternal: context.openExternal,
        ...(overlay === undefined
          ? {}
          : { setTitleBarOverlay: overlay }),
      },
      request,
    );
    return null;
  });
  ipcMain.handle(SHELL_CHANNELS.settingsGet, () => context.settings());
  ipcMain.handle(SHELL_CHANNELS.settingsSet, async (_event, patch: unknown) => {
    const saved = await context.saveSettings(patch);
    context.settingsChanged?.(saved);
    return saved;
  });
  ipcMain.handle(SHELL_CHANNELS.terminalOpen, async (event, sessionId: unknown) => {
    if (context.windowForEvent !== undefined && context.windowForEvent(event) === null) return { ok: false, reason: t('unknownWindow') };
    if (typeof sessionId !== 'string' || !sessionId.trim()) return { ok: false, reason: t('sessionInvalid') };
    if (context.openTerminal === undefined) return { ok: false, reason: t('terminalUnavailable') };
    return context.openTerminal(sessionId);
  });
  ipcMain.handle(SHELL_CHANNELS.agentWindowOpen, async (event, sessionId: unknown) => {
    if (context.windowForEvent !== undefined && context.windowForEvent(event) === null) throw new Error(t('unknownWindow'));
    if (typeof sessionId !== 'string' || !/^agent-[0-9a-f-]{36}$/u.test(sessionId)) throw new TypeError(t('agentInvalid'));
    if (context.openAgentWindow === undefined) throw new Error(t('agentsUnsupported'));
    await context.openAgentWindow(sessionId);
  });
  return true;
}

/**
 * Confirm the renderer actually received the preload bridge and is hardened.
 *
 * Two failures are silent and both have shipped:
 *
 *  - A preload that fails to load emits no `preload-error` for a sandboxed
 *    preload Electron cannot execute, and every renderer call is fire-and-forget,
 *    so features just quietly stop working. A `.mjs` preload shipped that way.
 *  - Flattening `webPreferences` makes Electron ignore `sandbox`,
 *    `contextIsolation` and `preload` together, so the renderer runs with
 *    *default*, weaker privileges while every unit test still passes.
 *
 * This checks the observable facts once after load and writes any failure to
 * stderr. The checks read the renderer's own globals rather than the options
 * object, because the options object is what lied: Node globals must be absent
 * from the page, and `process.sandboxed` must be true.
 *
 * It is diagnostic only: a weaker renderer must not stop the window from opening,
 * since the console still works without the desktop extras.
 */
export async function verifyPreloadBridge(window: ManagedWindow): Promise<boolean> {
  const target = window.webContents as unknown as {
    executeJavaScript?: (code: string) => Promise<unknown>;
  };
  if (target.executeJavaScript === undefined) return false;
  try {
    const report = await target.executeJavaScript(
      `JSON.stringify({
         bridge: typeof window.selbstlaufDesktop !== 'undefined'
           && typeof window.selbstlaufDesktop.shell === 'object',
         sandboxed: typeof process !== 'undefined' ? process.sandboxed === true : null,
         nodeLeaked: typeof window.require !== 'undefined'
           || typeof window.module !== 'undefined'
           || typeof window.Buffer !== 'undefined'
           || typeof window.global !== 'undefined',
         electronLeaked: typeof window.electron !== 'undefined'
           || typeof window.ipcRenderer !== 'undefined'
       })`,
    );
    const parsed = typeof report === 'string' ? JSON.parse(report) : null;
    if (parsed === null) {
      process.stderr.write('preload bridge check returned an unreadable result\n');
      return false;
    }

    const problems: string[] = [];
    if (parsed.bridge !== true) {
      problems.push('window.selbstlaufDesktop is not available in the renderer');
    }
    // `null` means `process` is absent entirely, which is the strongest form of
    // isolation; only an explicit `false` is a regression.
    if (parsed.sandboxed === false) {
      problems.push('the renderer is not sandboxed (webPreferences.sandbox was ignored)');
    }
    if (parsed.nodeLeaked === true) {
      problems.push('Node globals are reachable from the page (contextIsolation/nodeIntegration ignored)');
    }
    if (parsed.electronLeaked === true) {
      problems.push('the electron/ipcRenderer internals leaked onto the page');
    }

    if (problems.length > 0) {
      process.stderr.write(`renderer verification failed: ${problems.join('; ')}\n`);
      return false;
    }
    return true;
  } catch (error) {
    process.stderr.write(
      `preload bridge check failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return false;
  }
}

/**
 * Build the "tell the renderer to do something" function.
 * Commands travel over the window's `webContents`, which is the surface that
 * actually owns the renderer process; a window-level send does nothing in
 * Electron. The window is looked up on every call so a hidden-then-revived or
 * not-yet-created window is handled without the caller knowing.
 */
export function createRendererSender(
  window: () => ManagedWindow | null,
): (command: RendererCommand, section?: string) => void {
  return (command, section) => {
    const target = window();
    if (target === null || target.isDestroyed?.() === true) return;
    target.webContents.send?.(SHELL_CHANNELS.command, {
      command,
      ...(section === undefined ? {} : { section }),
    });
  };
}

export interface StartupApplication {
  exit?(status?: number): void;
  quit(): void;
}

export interface StartupFailureOptions {
  /** Print the failure; defaults to stderr. */
  readonly report?: (message: string) => void;
  /** Last-resort termination when Electron exposes no app; defaults to process.exit. */
  readonly terminate?: (code: number) => void;
}

export interface StartupFailureHandler {
  /** Remember the Electron app and cleanup to run if startup fails. */
  attach(app: StartupApplication, cleanup: () => Promise<void> | void): void;
  /** Report, clean up, then actually terminate the process. */
  handle(error: unknown): Promise<void>;
}

/**
 * The entry point's fatal-error path.
 *
 * Setting `process.exitCode` alone does not stop Electron's main process: the
 * app keeps running without a window, still holds the single-instance lock, and
 * a second launch silently quits. A failed startup must tear its service down
 * and exit for real.
 */
export function createStartupFailureHandler(options: StartupFailureOptions = {}): StartupFailureHandler {
  let app: StartupApplication | null = null;
  let cleanup: (() => Promise<void> | void) | null = null;
  const report = options.report ?? ((message: string) => { process.stderr.write(message); });
  const terminate = options.terminate ?? ((code: number) => { process.exit(code); });
  return {
    attach(application, release) {
      app = application;
      cleanup = release;
    },
    async handle(error: unknown): Promise<void> {
      report(`${error instanceof Error ? error.message : String(error)}\n`);
      const release = cleanup;
      cleanup = null;
      try {
        await release?.();
      } catch {
        // A failing cleanup must not keep a broken startup alive.
      }
      process.exitCode = 1;
      if (app?.exit !== undefined) {
        app.exit(1);
        return;
      }
      if (app?.quit !== undefined) {
        app.quit();
        return;
      }
      terminate(1);
    },
  };
}

const startupFailure = createStartupFailureHandler();

export async function main(): Promise<void> {
  const shell = (await import('electron' as string)) as unknown as ElectronShell;
  const { app } = shell;

  // A second launch must surface the window the first launch already owns rather
  // than starting a second watchdog service.
  if (app.requestSingleInstanceLock !== undefined && !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  // dist/src/main.js -> dist -> apps/desktop
  const appRoot = resolve(fileURLToPath(import.meta.url), '..', '..', '..');
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  const preloadPath = resolvePreloadPath({
    appRoot,
    ...(app.isPackaged === true && typeof resourcesPath === 'string' ? { resourcesPath } : {}),
  });
  // The window-restore helper ships in the service's own resource tree, so there is one asset layout
  // rather than two. Absent in a checkout, where the source path is used instead.
  const restoreScriptPath = resolveRestoreScriptPath(
    app.isPackaged === true && typeof resourcesPath === 'string' ? resourcesPath : undefined,
  );
  // The typing helper ships beside the restore helper, in the same service tree.
  const inputScriptPath = resolveInputScriptPath(
    app.isPackaged === true && typeof resourcesPath === 'string' ? resourcesPath : undefined,
  );

  const stateDirectory = resolveStateDirectory();
  // Tracked in a mutable box so the close handler always reads the current value.
  let closeToTray = true;
  let locale: DesktopLocale = DEFAULT_DESKTOP_LOCALE;

  let tray: TrayController | null = null;
  let serviceHost: BundledServiceHost | null = null;
  let agentWindows: ReturnType<typeof createAgentWindowManager> | null = null;
  let serviceOrigin: string | null = null;

  const mainWindow = createMainWindowManager({
    serviceOrigin: () => serviceOrigin,
    createWindow: (origin) => openWindow(shell, {
      serviceOrigin: origin,
      preloadPath,
      ...windowIcon(appRoot, resourcesPath),
    }),
    onClose: (event) => lifecycle.handleWindowClose(event),
  });

  const lifecycle = createLifecycle({
    window: () => mainWindow.current(),
    closeToTray: () => closeToTray,
    shutdown: {
      stopService: async () => {
        await serviceHost?.stop().catch(() => undefined);
      },
      destroyTray: () => {
        tray?.destroy();
        tray = null;
      },
      quit: () => app.quit(),
    },
    hasTray: () => tray !== null && tray.tray !== null,
  });

  startupFailure.attach(app, async () => {
    await serviceHost?.stop().catch(() => undefined);
    serviceHost = null;
    tray?.destroy();
    tray = null;
    const current = mainWindow.current();
    if (current !== null && current.isDestroyed() !== true) current.destroy?.();
  });

  // Preferences are read before the window opens so the first close already
  // honours them; a state directory that cannot be read keeps the defaults.
  const stored = await readDesktopSettings(stateDirectory).catch(() => DEFAULT_DESKTOP_SETTINGS);
  closeToTray = stored.closeToTray;
  locale = stored.locale;
  const t = (key: Parameters<typeof nativeMessage>[1], parameters = {}) => nativeMessage(locale, key, parameters);

  const sendToRenderer = createRendererSender(() => mainWindow.current());
  const rebuildApplicationMenu = () => installApplicationMenu(shell, {
    send: sendToRenderer,
    hide: () => mainWindow.current()?.hide(),
    openExternal: (url) => { void shell.shell.openExternal(url); },
  }, locale);

  /**
   * Register the shell IPC handlers before any window opens.
   *
   * The renderer reports its title-bar colour as soon as it paints, which happens
   * while the window is still loading — before `hostAndLaunch` resolves. Register
   * afterwards and that first report hits "No handler registered", which the
   * preload's fire-and-forget call swallows, leaving the native button strip on
   * its stale colour and splitting the top row into two visibly different strips.
   * `window` is read through a closure, so registering early is safe: the box is
   * populated by the time a report arrives.
   */
  registerShellHandlers(shell, {
    window: () => mainWindow.current(),
    locale: () => locale,
    windowForEvent: (event) => {
      const sender = (event as { sender?: unknown } | null)?.sender;
      return [mainWindow.current(), ...(agentWindows?.all() ?? [])].find((candidate) => candidate !== null && candidate.webContents === sender) ?? null;
    },
    openAgentWindow: async (sessionId) => {
      if (agentWindows === null) throw new Error(t('serviceStarting'));
      await agentWindows.open(sessionId);
    },
    quit: () => void lifecycle.shutdown(),
    openExternal: (url) => shell.shell.openExternal(url),
    settings: () => readDesktopSettings(stateDirectory).catch(() => DEFAULT_DESKTOP_SETTINGS),
    saveSettings: async (patch) => {
      const saved = await updateDesktopSettings(stateDirectory, patch);
      closeToTray = saved.closeToTray;
      if (locale !== saved.locale) {
        locale = saved.locale;
        rebuildApplicationMenu();
        tray?.setLocale(locale);
      }
      return saved;
    },
    settingsChanged: (settings) => {
      for (const viewer of [mainWindow.current(), ...(agentWindows?.all() ?? [])]) {
        if (viewer !== null && !viewer.isDestroyed()) viewer.webContents.send?.(SHELL_CHANNELS.settingsChanged, settings);
      }
    },
    openTerminal: (sessionId) => openSessionTerminal(sessionId, {
      locale,
      sessions: async () => {
        const origin = serviceHost?.origin ?? (await resolveDesktopTarget()).url;
        if (!/^https?:\/\//u.test(origin)) throw new Error(t('serviceUnavailable'));
        const responses = await Promise.all([fetch(`${origin}/api/sessions`), fetch(`${origin}/api/agents`)]);
        const sessions: TerminalSession[] = [];
        for (const response of responses) {
          if (!response.ok) throw new Error(t('sessionsReadFailed', { detail: response.status }));
          const body = await response.json() as { sessions?: readonly TerminalSession[] };
          sessions.push(...(body.sessions ?? []));
        }
        return sessions;
      },
      preference: () => readDesktopSettings(stateDirectory).then((settings) => settings.preferredTerminal),
    }),
    // The title bar is painted from the live palette, so its colour changes with
    // the theme, the contrast slider and the accent. A fixed overlay colour
    // cannot match it; the renderer reports what it painted and the native strip
    // follows.
    setTitleBarOverlay: (colors, requester) => {
      requester?.setTitleBarOverlay?.({
        color: colors.color,
        ...(colors.symbolColor === undefined ? {} : { symbolColor: colors.symbolColor }),
        height: TITLE_BAR_OVERLAY.height,
      });
    },
    /**
     * Preview the window a watched session runs in.
     *
     * The service origin is resolved lazily from the same record the rest of the desktop shell
     * reads, because this handler is registered before the service is hosted. The session list
     * comes from the service rather than from the renderer, which is what bounds the capability
     * to windows this app already monitors — the renderer names a session, never a window.
     */
    previewWindow: async (sessionId) => {
      const capturer = shell.desktopCapturer;
      if (capturer === undefined) {
        return { state: 'unsupported', reason: t('captureUnavailable') } as const;
      }
      const restoreOptions = restoreScriptPath === undefined ? {} : { scriptPath: restoreScriptPath };
      return captureSessionWindow(
        {
          getSources: (options) => capturer.getSources(options),
          // A minimized window is not enumerated at all, so it is shown briefly to let it render, then
          // minimized again. Both calls use the non-activating variants, so a preview never takes focus.
          showWithoutActivating: (handle) => showWindowWithoutActivating(handle, restoreOptions),
          minimizeAgain: (handle, restore) => minimizeWindowAgain(handle, restore, restoreOptions),
          locale,
          sessions: async () => {
            const record = await readWatchdogRecord(stateDirectory);
            if (record === null) return [];
            const origin = watchdogOrigin(record.port);
            const response = await fetch(`${origin}/api/sessions`);
            if (!response.ok) throw new Error(t('sessionsReadFailed', { detail: response.status }));
            const body = (await response.json()) as { sessions?: readonly PreviewSession[] };
            return body.sessions ?? [];
          },
        },
        sessionId,
      );
    },
    /**
     * Type a line into a session's window.
     *
     * The session id is resolved against the service's own list, exactly as the preview does, so the renderer
     * cannot point this at an arbitrary window. Two refusals sit in front of the typing itself: a session with no
     * window, and a window shared by several sessions — measured on this machine, two Tabby Codex sessions share
     * one window, and text typed into it would reach whichever pane holds the focus inside it rather than the
     * session the person chose.
     */
    typeIntoWindow: async (sessionId, text, submit) => {
      let sessions: readonly PreviewSession[];
      try {
        const record = await readWatchdogRecord(stateDirectory);
        if (record === null) return { ok: false, reason: t('serviceUnavailable') };
        const response = await fetch(`${watchdogOrigin(record.port)}/api/sessions`);
        if (!response.ok) return { ok: false, reason: t('sessionsReadFailed', { detail: response.status }) };
        const body = (await response.json()) as { sessions?: readonly PreviewSession[] };
        sessions = body.sessions ?? [];
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }

      const session = sessions.find((entry) => entry.id === sessionId);
      if (session === undefined) return { ok: false, reason: t('sessionClosed') };
      const handle = session.host?.windowHandle ?? null;
      if (handle === null) return { ok: false, reason: t('noWritableWindow') };

      const sharedBy = sessions.filter((entry) => (entry.host?.windowHandle ?? null) === handle).length;
      const refusal = typingRefusal(sharedBy, locale);
      if (refusal !== null) return { ok: false, reason: refusal };

      return await typeIntoWindow(
        handle,
        text,
        submit,
        restoreScriptPath === undefined ? {} : { scriptPath: inputScriptPath },
      );
    },
  });

  let hosted: HostedDesktop;
  try {
    hosted = await hostAndLaunch(shell, {
      appRoot,
      preloadPath,
      ...(app.isPackaged === true && typeof resourcesPath === 'string' ? { resourcesPath } : {}),
      onHost: (host) => { serviceHost = host; },
      attach: (opened) => {
        mainWindow.adopt(opened);
        // Verify the renderer really received the bridge. A preload that fails to
        // load is otherwise invisible: the renderer's calls are fire-and-forget,
        // so the window simply loses its title-bar colour report, the menus their
        // actions and the settings page its store with nothing in the log.
        void verifyPreloadBridge(opened);
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Packaged installs must stay usable when the service is already running or the
    // bundled artifacts are missing; the recorded service is the fallback target.
    const fallback = await resolveDesktopTarget().catch(() => null);
    if (fallback === null || fallback.kind !== 'service') {
      await (serviceHost as BundledServiceHost | null)?.stop().catch(() => undefined);
      serviceHost = null;
      throw error;
    }
    process.stderr.write(`${message}\nfalling back to the recorded watchdog service\n`);
    const opened = openWindow(shell, { serviceOrigin: fallback.url, preloadPath, ...windowIcon(appRoot, resourcesPath) });
    mainWindow.adopt(opened);
    try {
      await opened.loadURL(fallback.url);
    } catch (fallbackError) {
      await (serviceHost as BundledServiceHost | null)?.stop().catch(() => undefined);
      serviceHost = null;
      throw fallbackError;
    }
    hosted = { target: fallback, host: serviceHost, window: opened };
  }
  serviceHost = hosted.host;

  const origin = hosted.target.url;
  serviceOrigin = origin;
  agentWindows = createAgentWindowManager(shell, {
    serviceOrigin: origin, preloadPath, ...windowIcon(appRoot, resourcesPath),
    locale: () => locale,
    agents: async () => {
      const response = await fetch(`${origin}/api/agents`);
      if (!response.ok) throw new Error(t('agentsReadFailed', { detail: response.status }));
      const body = await response.json() as { sessions?: { id: string; title: string }[] };
      return body.sessions ?? [];
    },
  });
  const startupClient = { origin };

  const revealWindow = (): void => { void mainWindow.reveal(); };

  rebuildApplicationMenu();

  tray = installTray({
    locale,
    dependencies: {
      createIcon: (path) =>
        path === undefined || shell.nativeImage === undefined ? null : shell.nativeImage.createFromPath(path),
      createTray: (icon) => (shell.Tray === undefined ? null : new shell.Tray(icon)),
      buildMenu: (template) => {
        if (shell.Menu === undefined) return null;
        return shell.Menu.buildFromTemplate(template as unknown[]);
      },
    },
    actions: {
      // The tray is the way back into a window that was really closed
      // (close-to-tray off, or no tray with another window still open), so it
      // asks for a live window and lets the manager recreate one when needed.
      window: () => mainWindow.ensure(),
      send: sendToRenderer,
      readStartup: () => readStartupState(startupClient).then((state) => state.installed),
      toggleStartup: (installed) =>
        setStartupInstalled(startupClient, installed).then(async (state) => {
          // Windows renders a static context menu, so the checkbox is repainted
          // from the service's answer rather than from the click.
          await tray?.refreshStartupState();
          return state.installed;
        }),
      quit: () => void lifecycle.shutdown(),
    },
    ...windowIcon(appRoot, resourcesPath),
  });

  // The startup task can be created or removed by the service at any time, so
  // the checkbox is refreshed once the tray exists rather than staying stale.
  void tray.refreshStartupState();

  app.on('second-instance', () => revealWindow());
  app.on('window-all-closed', () => {
    lifecycle.handleWindowAllClosed();
  });
  process.stdout.write(`desktop target: ${hosted.target.kind} ${hosted.target.url}\n`);
}


export interface PreloadPathOptions {
  readonly appRoot: string;
  readonly resourcesPath?: string;
}

/** The packaged build copies the preload next to the asar; the dev tree keeps it in src. */
export function resolvePreloadPath(options: PreloadPathOptions): string {
  if (options.resourcesPath !== undefined && options.resourcesPath.trim().length > 0) {
    return resolve(options.resourcesPath, 'preload.cjs');
  }
  return resolve(options.appRoot, 'src', 'preload.cjs');
}

/**
 * The page a window shows when there is no service to load.
 *
 * Its colours are the console's own dark palette rather than an unrelated pair of
 * blues: this page *is* the app from the user's point of view, and it used to
 * answer with `#0b1120` on `#e2e8f0` while the window behind it was black — the
 * one screen that looks like a different application. The three values are the
 * ones the renderer paints for the same tokens, so the fallback and the real page
 * agree: page `--bg`, text `--text`, panel `--panel` (`mix(background, #ffffff,
 * 0.012 + contrast/1400)` for the built-in dark palette).
 */
const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Selbstlauf Console</title>
    <style>
      :root { color-scheme: dark; }
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #000000; color: #e9eef0; font: 15px/1.6 "Segoe UI", system-ui, sans-serif; }
      main { max-width: 32rem; padding: 2rem; text-align: center; }
      code { background: #0f0f0f; border: 1px solid #3d3e3f; border-radius: 4px; padding: 0.15rem 0.4rem; font-size: 0.9em; }
    </style>
  </head>
  <body>
    <main>
      <h1>Selbstlauf Console</h1>
      <p>The local continuation watchdog is not running.</p>
      <p>Start it with <code>scripts/continuation/start-watchdog.ps1</code>, then reopen this window.</p>
    </main>
  </body>
</html>`;

// Electron sets process.argv[1] to the app directory (".") or the script path while the
// module is imported, and omits it entirely for a packaged launch.
if (isMainModule(process.argv, import.meta.url, { isPackaged: isPackagedProcess() })) {
  void main().catch((error: unknown) => startupFailure.handle(error));
}

/** Electron defines resourcesPath only in a packaged build. */
function isPackagedProcess(): boolean {
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  return typeof resourcesPath === 'string' && resourcesPath.length > 0;
}

/**
 * True when this module is the process entry point.
 *
 * Electron passes the script path or the app directory in argv[1] for unpackaged
 * launches ("electron ." / "electron dist/src/main.js"), but a packaged app is
 * started from its executable with no script argument at all. A packaged process
 * therefore counts as the entry whenever resourcesPath is set, which Electron only
 * defines for packaged builds.
 */
export function isMainModule(
  argv: readonly string[] = process.argv,
  moduleUrl: string = import.meta.url,
  options: { readonly isPackaged?: boolean } = {},
): boolean {
  const entry = argv[1];
  const self = fileURLToPath(moduleUrl);
  if (entry !== undefined && entry.length > 0) {
    const candidate = resolve(entry);
    if (candidate === self) return true;
    // "electron ." passes the app directory; the entry module lives in its dist tree.
    if (resolve(candidate, 'dist', 'src', 'main.js') === self) return true;
  }
  if (options.isPackaged !== true) return false;
  // A packaged launch has no script argument, so the module path is the only
  // signal left: the packaged layout always places the main script at
  // dist/src/main.js (inside app.asar), and no other shipped module lives there.
  return self.replaceAll('\\', '/').endsWith('/dist/src/main.js');
}

