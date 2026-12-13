import { computed, ref, shallowRef } from "vue";
import {
  RemoteClient,
  RemoteError,
  normalizeAddress,
  type AgentCatalog,
  type AgentOutput,
  type AgentSession,
  type AgentTool,
  type ConnectionStatus,
  type Health,
  type RemoteInfo,
  type Session,
  type SessionOutput,
} from "../client";
import { credentials, type CredentialStore } from "../credentials";
import { canWriteMonitoredSession } from "../session-presentation";

export interface SavedDevice {
  address: string;
  name: string;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface RemoteControlOptions {
  clientFactory?: (address: string, token: string) => RemoteClient;
  credentialStore?: CredentialStore;
  storage?: StorageLike;
  schedule?: (work: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  cancelSchedule?: (timer: ReturnType<typeof setTimeout>) => void;
}

const DEVICES_KEY = "selbstlauf.devices";
const ACTIVE_DEVICE_KEY = "selbstlauf.active-device";
const selectionKey = (host: string) => `selbstlauf.selection:${host}`;
const pendingKey = (host: string, agent: AgentSession) => `selbstlauf.pending:${host}:${agent.id}`;

// Never match a replacement process, a different conversation on the same PID,
// or a similarly named window in the same project.
function identity(item: Session | AgentSession) {
  return "conversationId" in item
    ? JSON.stringify(["session", item.id, item.startedAtMs, item.rootPid, item.conversationId])
    : JSON.stringify(["terminal", item.id, item.startedAtMs, item.pid]);
}

function matchSelection<T extends Session | AgentSession>(items: T[], key: string) {
  const matches = items.filter((item) => identity(item) === key);
  return matches.length === 1 ? matches[0] : null;
}
// Match the desktop's replay buffer; live xterm pages still receive all data.
const MAX_AGENT_HISTORY_CHARS = 2 * 1024 * 1024;

function browserStorage(): StorageLike | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

function readDevices(storage: StorageLike | undefined): SavedDevice[] {
  try {
    const value: unknown = JSON.parse(storage?.getItem(DEVICES_KEY) || "[]");
    if (!Array.isArray(value)) return [];
    const unique = new Map<string, SavedDevice>();
    for (const entry of value) {
      if (!entry || typeof entry.address !== "string" || typeof entry.name !== "string") continue;
      try {
        const address = normalizeAddress(entry.address);
        unique.set(address, { address, name: entry.name.trim() || address });
      } catch {
        // Invalid stale device records are ignored.
      }
    }
    return [...unique.values()];
  } catch {
    return [];
  }
}

function readActiveDevice(storage: StorageLike | undefined): string {
  try {
    const address = storage?.getItem(ACTIVE_DEVICE_KEY);
    return address ? normalizeAddress(address) : "";
  } catch {
    return "";
  }
}

export function useRemoteControl(options: RemoteControlOptions = {}) {
  const store = options.storage ?? browserStorage();
  const credentialStore = options.credentialStore ?? credentials;
  const schedule = options.schedule ?? ((work, delay) => setTimeout(work, delay));
  const cancelSchedule = options.cancelSchedule ?? clearTimeout;
  const makeClient = options.clientFactory ?? ((host, token) => new RemoteClient(host, token));

  const devices = ref<SavedDevice[]>(readDevices(store));
  const address = ref(readActiveDevice(store) || devices.value[0]?.address || "");
  const code = ref("");
  const deviceName = ref("我的手机");
  const connected = ref("");
  const hostName = ref("");
  const info = ref<RemoteInfo | null>(null);
  const health = ref<Health | null>(null);
  const sessions = ref<Session[]>([]);
  const selectedSession = shallowRef<Session | null>(null);
  const sessionOutput = ref<SessionOutput | null>(null);
  const catalog = ref<AgentCatalog | null>(null);
  const agents = ref<AgentSession[]>([]);
  const selectedAgent = shallowRef<AgentSession | null>(null);
  const agentOutput = ref("");
  const agentOutputPage = shallowRef<AgentOutput | null>(null);
  const inputNeedsReview = ref(false);
  const connectionStatus = ref<ConnectionStatus>("disconnected");
  const busy = ref(false);
  const error = ref("");
  const actionError = ref("");
  const pollError = ref("");

  let client: RemoteClient | null = null;
  let connection = 0;
  let operation = 0;
  let pendingActions = 0;
  let actionGeneration = 0;
  let snapshotRequest = 0;
  let refreshPending: { version: number; work: Promise<void> } | null = null;
  let sessionRequest = 0;
  let generation = 0;
  let cursor = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let restoreSelection = false;
  let selectionIdentity = "";
  let snapshotOffline = false;
  let terminalOffline = false;
  let writer = "";
  let sequence = 0;
  let writing = false;

  const activeDevice = computed(() => devices.value.find((item) => item.address === connected.value) ?? null);
  const runningSessions = computed(() => sessions.value.filter((session) => session.runningTurn === true).length);
  const runningAgents = computed(() => agents.value.filter((agent) => agent.status === "running").length);
  const credentialKey = (host: string) => `selbstlauf.token:${host}`;

  function persistDevices(next = devices.value) {
    devices.value = next;
    try {
      store?.setItem(DEVICES_KEY, JSON.stringify(next));
    } catch {
      // The current connection remains usable if preference storage is full.
    }
  }

  function rememberDevice(device: SavedDevice) {
    persistDevices([
      ...devices.value.filter((entry) => entry.address !== device.address),
      device,
    ]);
    try {
      store?.setItem(ACTIVE_DEVICE_KEY, device.address);
    } catch {
      // Non-critical preference.
    }
  }

  function clearPolling() {
    generation += 1;
    if (timer !== undefined) cancelSchedule(timer);
    timer = undefined;
  }

  function invalidateSnapshot() {
    snapshotRequest += 1;
    refreshPending = null;
  }

  function rememberSelection(item: AgentSession | Session | null, host = connected.value) {
    if (!host) return;
    if (item) selectionIdentity = identity(item);
    try {
      if (item) store?.setItem(selectionKey(host), selectionIdentity);
      else store?.removeItem(selectionKey(host));
    } catch { /* The current view still works with storage disabled. */ }
  }

  function updateAvailability() {
    if (!client) return;
    connectionStatus.value = terminalOffline || snapshotOffline ? "reconnecting" : "connected";
    pollError.value = terminalOffline || snapshotOffline ? "连接中断，正在重试。电脑上的任务会继续运行。" : "";
  }

  function clearSelection() {
    restoreSelection = false;
    selectionIdentity = "";
    rememberSelection(null);
    clearPolling();
    sessionRequest += 1;
    selectedSession.value = null;
    sessionOutput.value = null;
    selectedAgent.value = null;
    agentOutput.value = "";
    agentOutputPage.value = null;
    inputNeedsReview.value = false;
    writing = false;
    cursor = 0;
    terminalOffline = false;
    if (connected.value) updateAvailability();
  }

  function resetRemoteState() {
    connection += 1;
    invalidateSnapshot();
    pendingActions = 0;
    client = null;
    connected.value = "";
    snapshotOffline = false;
    clearSelection();
    hostName.value = "";
    info.value = null;
    health.value = null;
    sessions.value = [];
    catalog.value = null;
    agents.value = [];
    pollError.value = "";
  }

  function recordError(cause: unknown, target = actionError) {
    target.value = cause instanceof Error ? cause.message : "连接失败，请检查电脑地址和网络";
    if (cause instanceof RemoteError && cause.status === 401) {
      rememberSelection(null, connected.value || address.value);
      resetRemoteState();
      connectionStatus.value = "needs_pairing";
      actionGeneration += 1;
      busy.value = false;
    }
  }

  async function revokePairedDevice(next: RemoteClient, host: string, token: string) {
    next.setToken(token);
    try { await next.request<void>("/device", "DELETE"); } catch { /* Best effort while offline. */ }
    const key = credentialKey(host);
    try {
      // A connection for this host may already have saved a newer token. Remove
      // only the credential produced by this stale pairing attempt.
      if ((await credentialStore.get({ key })).value === token) await credentialStore.remove({ key });
    } catch { /* Revoking the server-side device is still worthwhile. */ }
  }

  function isCurrent(next: RemoteClient, version: number) {
    return !disposed && next === client && version === connection;
  }

  async function action(work: () => Promise<void>): Promise<boolean> {
    if (disposed || !client || connectionStatus.value !== "connected") return false;
    const version = connection;
    const actionVersion = actionGeneration;
    const id = ++operation;
    pendingActions += 1;
    busy.value = true;
    actionError.value = "";
    try {
      await work();
      return !disposed && version === connection && client !== null;
    } catch (cause) {
      if (!disposed && version === connection && actionVersion === actionGeneration &&
          (id === operation || (cause instanceof RemoteError && cause.status === 401))) recordError(cause);
      return false;
    } finally {
      if (!disposed && version === connection && actionVersion === actionGeneration) {
        pendingActions -= 1;
        busy.value = pendingActions > 0;
      }
    }
  }

  async function loadSnapshot(next: RemoteClient, version: number, revision: number) {
    const [nextInfo, nextHealth, sessionPage, nextCatalog, agentPage] = await Promise.all([
      next.request<RemoteInfo>("/info"),
      next.request<Health>("/health"),
      next.request<{ sessions: Session[] }>("/sessions"),
      next.request<AgentCatalog>("/agents/catalog"),
      next.request<{ sessions: AgentSession[] }>("/agents"),
    ]);
    if (!isCurrent(next, version) || revision !== snapshotRequest) return false;
    info.value = nextInfo;
    hostName.value = nextInfo.name || next.address;
    health.value = nextHealth;
    sessions.value = sessionPage.sessions;
    catalog.value = nextCatalog;
    agents.value = agentPage.sessions;
    if (selectedSession.value) {
      const nextSession = matchSelection(sessionPage.sessions, selectionIdentity);
      if (nextSession) selectedSession.value = nextSession;
      else clearSelection();
    }
    if (selectedAgent.value) {
      const nextAgent = matchSelection(agentPage.sessions, selectionIdentity);
      if (nextAgent) selectedAgent.value = nextAgent;
      else clearSelection();
    }
    return true;
  }

  async function acceptConnection(host: string) {
    connected.value = host;
    snapshotOffline = false;
    updateAvailability();
    error.value = "";
    rememberDevice({ address: host, name: hostName.value || host });
    if (!restoreSelection) return;
    restoreSelection = false;
    let key: string | null;
    try { key = store?.getItem(selectionKey(host)) ?? null; } catch { return; }
    if (!key) return;
    const agent = matchSelection(agents.value, key);
    const session = matchSelection(sessions.value, key);
    if (agent) await openAgent(agent);
    else if (session) await openSession(session);
    else {
      rememberSelection(null);
      actionError.value = "上次查看的会话已不可用，请重新选择。";
    }
  }

  async function connect(device?: SavedDevice, restoreView = false): Promise<boolean> {
    if (disposed) return false;
    operation += 1;
    busy.value = true;
    error.value = "";
    actionError.value = "";
    resetRemoteState();
    restoreSelection = restoreView;
    const version = connection;
    connectionStatus.value = "connecting";
    try {
      const host = normalizeAddress(device?.address ?? address.value);
      address.value = host;
      if (device) code.value = "";
      // Explicit re-pairing must also work after a Keystore key was lost or
      // encrypted preferences became unreadable.
      const pairingCode = device ? "" : code.value.trim();
      let savedToken: string | null = null;
      if (!pairingCode) {
        try {
          savedToken = (await credentialStore.get({ key: credentialKey(host) })).value;
        } catch {
          if (version === connection && !disposed) connectionStatus.value = "needs_pairing";
          throw new Error("无法读取已保存的凭据，请输入电脑新生成的配对码重新配对");
        }
      }
      if (version !== connection || disposed) return false;
      const next = makeClient(host, savedToken ?? "");
      if (pairingCode || !savedToken) {
        if (!pairingCode) {
          connectionStatus.value = "needs_pairing";
          throw new Error("请输入电脑显示的一次性配对码");
        }
        const paired = await next.pair(pairingCode, deviceName.value.trim() || "Android");
        if (version !== connection || disposed) {
          await revokePairedDevice(next, host, paired.token);
          return false;
        }
        try {
          await credentialStore.set({ key: credentialKey(host), value: paired.token });
        } catch {
          if (version === connection && !disposed) {
            connectionStatus.value = "needs_pairing";
            code.value = "";
          }
          // A token which cannot be kept safely should not remain authorized.
          await revokePairedDevice(next, host, paired.token);
          throw new Error("无法安全保存配对凭据，请检查手机存储后生成新配对码重试");
        }
        if (version !== connection || disposed) {
          await revokePairedDevice(next, host, paired.token);
          return false;
        }
        code.value = "";
        rememberSelection(null, host);
      }
      client = next;
      const loaded = await loadSnapshot(next, version, ++snapshotRequest);
      if (!loaded || !isCurrent(next, version)) return false;
      await acceptConnection(host);
      return isCurrent(next, version);
    } catch (cause) {
      if (version === connection && !disposed) {
        // Keep the authenticated client on a cold offline start. Heartbeats
        // retry only reads, never the one-time pairing or a pending action.
        if (client && !(cause instanceof RemoteError && cause.status === 401)) {
          snapshotOffline = true;
          updateAvailability();
          error.value = "暂时无法读取电脑状态，正在重连。";
          return false;
        }
        client = null;
        recordError(cause, error);
        if (connectionStatus.value !== "needs_pairing") connectionStatus.value = "disconnected";
      }
      return false;
    } finally {
      if (version === connection && !disposed) busy.value = pendingActions > 0;
    }
  }

  async function restore(): Promise<boolean> {
    const active = devices.value.find((entry) => entry.address === address.value);
    return active ? connect(active, true) : false;
  }

  async function refresh(): Promise<void> {
    const current = client;
    if (!current || disposed || connectionStatus.value === "connecting") return;
    const version = connection;
    if (refreshPending?.version === version) return refreshPending.work;
    const revision = ++snapshotRequest;
    const work = (async () => {
      try {
        if (!await loadSnapshot(current, version, revision)) return;
        if (!connected.value) return await acceptConnection(current.address);
        snapshotOffline = false;
        updateAvailability();
        if (selectedSession.value && !busy.value) await readSession(current, selectedSession.value, version);
      } catch (cause) {
        if (!isCurrent(current, version) || revision !== snapshotRequest) return;
        if (cause instanceof RemoteError && cause.status === 401) {
          recordError(cause);
        } else {
          snapshotOffline = true;
          updateAvailability();
        }
      }
    })();
    refreshPending = { version, work };
    try { await work; } finally {
      if (refreshPending?.work === work) refreshPending = null;
    }
  }

  async function forget(device: SavedDevice): Promise<void> {
    if (disposed) return;
    const version = connection;
    const current = client;
    const wasConnected = device.address === connected.value && current !== null;
    const key = credentialKey(device.address);
    let credentialBefore: string | null | undefined;
    let credentialReadable = false;
    try {
      credentialBefore = (await credentialStore.get({ key })).value;
      credentialReadable = true;
    } catch { /* Do not block remote revocation. */ }
    try {
      if (wasConnected && current) {
        try {
          await current.request<void>("/device", "DELETE");
        } catch (cause) {
          if (!(cause instanceof RemoteError && cause.status === 401)) throw cause;
        }
      }
      // A successful revocation still needs local cleanup after a computer
      // switch, unless a new pairing replaced the credential in the meantime.
      let forgetLocalDevice = version === connection;
      if (version !== connection && credentialReadable) {
        const credentialAfter = await credentialStore.get({ key });
        // A re-pair may have saved a replacement token while revocation was
        // in flight. Forget only the credential that existed when requested.
        forgetLocalDevice = credentialAfter.value === credentialBefore;
      }
      if (forgetLocalDevice) {
        await credentialStore.remove({ key });
        rememberSelection(null, device.address);
        persistDevices(devices.value.filter((entry) => entry.address !== device.address));
        if (address.value === device.address) {
          code.value = "";
          address.value = devices.value[0]?.address ?? "";
          try {
            if (address.value) store?.setItem(ACTIVE_DEVICE_KEY, address.value);
            else store?.removeItem(ACTIVE_DEVICE_KEY);
          } catch {
            // Preference cleanup does not affect credential removal.
          }
        }
      }
      if (forgetLocalDevice && device.address === (connected.value || client?.address)) {
        resetRemoteState();
        busy.value = false;
        connectionStatus.value = "disconnected";
      }
    } catch (cause) {
      if (version === connection && !disposed) recordError(cause);
    }
  }

  async function readSession(current: RemoteClient, session: Session, version: number) {
    const revision = ++sessionRequest;
    const output = await current.request<SessionOutput>(`/sessions/${encodeURIComponent(session.id)}/output`);
    if (isCurrent(current, version) && revision === sessionRequest && selectedSession.value?.id === session.id) {
      if (output.sessionId !== session.id) throw new Error("会话输出与所选目标不匹配");
      sessionOutput.value = output;
    }
  }

  async function openSession(session: Session): Promise<void> {
    const current = client;
    if (!current || !connected.value) return;
    const version = connection;
    clearSelection();
    selectedSession.value = session;
    rememberSelection(session);
    sessionOutput.value = null;
    await action(() => readSession(current, session, version));
  }

  async function sessionAction(kind: "pause" | "resume" | "focus", session = selectedSession.value) {
    const current = client;
    if (!current || !session) return false;
    const version = connection;
    return action(async () => {
      await current.request(`/sessions/${encodeURIComponent(session.id)}/${kind}`, "POST");
      if (!isCurrent(current, version)) return;
      invalidateSnapshot();
      await refresh();
      const updated = sessions.value.find((item) => item.id === session.id);
      if (isCurrent(current, version) && updated && selectedSession.value?.id === session.id) selectedSession.value = updated;
    });
  }

  async function inject(prompt: string, session = selectedSession.value) {
    const current = client;
    if (!current || busy.value || !session || !canWriteMonitoredSession(session) || !prompt.trim()) return false;
    const version = connection;
    const sent = await action(async () => {
      await current.request(`/sessions/${encodeURIComponent(session.id)}/inject`, "POST", { prompt: prompt.trim() });
    });
    if (!sent) return false;
    if (isCurrent(current, version) && selectedSession.value?.id === session.id) {
      await action(() => readSession(current, session, version));
    }
    // A failed output refresh must not turn an accepted prompt into a retry.
    return !disposed && version === connection;
  }

  async function setWatchdog(running: boolean) {
    const current = client;
    if (!current) return false;
    const version = connection;
    return action(async () => {
      await current.request(`/watchdog/${running ? "start" : "stop"}`, "POST");
      if (!isCurrent(current, version)) return;
      invalidateSnapshot();
      const nextHealth = await current.request<Health>("/health");
      if (isCurrent(current, version)) health.value = nextHealth;
    });
  }

  async function launchAgent(form: { tool: AgentTool; cwd: string; title?: string }): Promise<AgentSession | null> {
    const current = client;
    if (!current) return null;
    const version = connection;
    const selection = generation;
    let launched: AgentSession | null = null;
    await action(async () => {
      const nextAgent = await current.request<AgentSession>("/agents", "POST", {
        tool: form.tool,
        cwd: form.cwd.trim(),
        ...(form.title?.trim() ? { title: form.title.trim() } : {}),
        cols: 100,
        rows: 30,
      });
      if (!isCurrent(current, version)) return;
      invalidateSnapshot();
      agents.value = [nextAgent, ...agents.value.filter((entry) => entry.id !== nextAgent.id)];
      if (selection !== generation) return;
      launched = nextAgent;
      await openAgent(launched);
    });
    return isCurrent(current, version) ? launched : null;
  }

  async function openAgent(agent: AgentSession | null) {
    if (disposed || (agent && (!client || !connected.value))) return;
    clearSelection();
    if (!agent || !client) return;
    selectedAgent.value = agent;
    rememberSelection(agent);
    try { inputNeedsReview.value = !!store?.getItem(pendingKey(connected.value, agent)); }
    catch { /* Storage is optional. Never restore input text. */ }
    const version = generation;
    await pollAgent(version);
  }

  async function pollAgent(version: number) {
    const current = client;
    const agent = selectedAgent.value;
    if (!current || !agent || version !== generation || disposed) return;
    try {
      const page = await current.request<AgentOutput>(
        `/agents/${encodeURIComponent(agent.id)}/output?after=${cursor}`,
      );
      if (current !== client || version !== generation || disposed) return;
      if (identity(page.session) !== selectionIdentity || !Number.isSafeInteger(page.fromOffset) ||
          page.fromOffset < 0 || !Number.isSafeInteger(page.offset) || page.offset !== page.fromOffset + page.data.length ||
          (!page.reset && page.fromOffset !== cursor)) {
        clearSelection();
        pollError.value = "输出与所选终端或游标不匹配，请重新选择窗口。";
        return;
      }
      agentOutput.value = page.reset ? page.data : agentOutput.value + page.data;
      if (agentOutput.value.length > MAX_AGENT_HISTORY_CHARS) {
        let start = agentOutput.value.length - MAX_AGENT_HISTORY_CHARS;
        if (/[\uDC00-\uDFFF]/u.test(agentOutput.value[start]!)) start += 1;
        agentOutput.value = agentOutput.value.slice(start);
      }
      agentOutputPage.value = page;
      cursor = page.offset;
      selectedAgent.value = page.session;
      agents.value = agents.value.map((entry) => entry.id === page.session.id ? page.session : entry);
      terminalOffline = false;
      updateAvailability();
      if (page.session.status !== "exited") timer = schedule(() => void pollAgent(version), page.data ? 80 : 900);
    } catch (cause) {
      if (current !== client || version !== generation || disposed) return;
      if (cause instanceof RemoteError && cause.status === 401) {
        recordError(cause, pollError);
        return;
      }
      if (cause instanceof RemoteError && cause.status === 404) {
        clearSelection();
        invalidateSnapshot();
        agents.value = agents.value.filter((item) => item.id !== agent.id);
        pollError.value = cause.message;
        return;
      }
      terminalOffline = true;
      updateAvailability();
      timer = schedule(() => void pollAgent(version), 3_000);
    }
  }

  async function sendAgentInput(data: string, target = selectedAgent.value?.id, more = false) {
    const current = client;
    const agent = selectedAgent.value;
    if (!current || !agent || agent.id !== target || !data || agent.status !== "running" || !agentOutputPage.value ||
        writing || inputNeedsReview.value || disposed || connectionStatus.value !== "connected") return false;
    const selection = generation;
    const key = pendingKey(connected.value, agent);
    writer ||= Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const requestId = `${writer}:${++sequence}`;
    writing = true;
    // A WebView can die between the PTY write and the HTTP receipt. Persist
    // only the opaque pending ID. Neither a heartbeat nor a restart retries it.
    try { store?.setItem(key, requestId); } catch { /* In-memory guard still applies. */ }
    const accepted = await action(async () => {
      const response = await current.request<{ ok: boolean }>(`/agents/${encodeURIComponent(agent.id)}/input`, "POST", { data, requestId });
      if (response?.ok !== true) throw new Error("电脑未确认终端输入");
      try { if (!more && store?.getItem(key) === requestId) store.removeItem(key); } catch { /* Ask for review on restart. */ }
    });
    if (selection !== generation || current !== client || disposed) return false;
    writing = false;
    inputNeedsReview.value = !accepted;
    return accepted;
  }

  function confirmInputReviewed() {
    const agent = selectedAgent.value;
    if (!agent || !inputNeedsReview.value || !agentOutputPage.value || connectionStatus.value !== "connected") return;
    try { store?.removeItem(pendingKey(connected.value, agent)); } catch { /* Best effort. */ }
    inputNeedsReview.value = false;
    actionError.value = "";
  }

  async function resizeAgent(cols: number, rows: number, target = selectedAgent.value?.id): Promise<boolean> {
    const current = client;
    const agent = selectedAgent.value;
    if (!current || !agent || agent.id !== target || agent.status !== "running" ||
        !Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return false;
    const version = connection;
    return action(async () => {
      const resized = await current.request<AgentSession>(`/agents/${encodeURIComponent(agent.id)}/resize`, "POST", { cols, rows });
      if (!isCurrent(current, version)) return;
      if (resized?.id === agent.id) {
        agents.value = agents.value.map((entry) => entry.id === agent.id ? resized : entry);
        if (selectedAgent.value?.id === agent.id) selectedAgent.value = resized;
      }
    });
  }

  async function agentAction(kind: "interrupt" | "terminate", agent = selectedAgent.value) {
    const current = client;
    if (!current || !agent) return false;
    const version = connection;
    return action(async () => {
      await current.request(`/agents/${encodeURIComponent(agent.id)}/${kind}`, "POST");
      if (isCurrent(current, version)) {
        invalidateSnapshot();
        await refresh();
      }
    });
  }

  async function removeAgent(agent = selectedAgent.value) {
    const current = client;
    if (!current || !agent) return false;
    const version = connection;
    return action(async () => {
      await current.request(`/agents/${encodeURIComponent(agent.id)}`, "DELETE");
      if (!isCurrent(current, version)) return;
      try { store?.removeItem(pendingKey(connected.value, agent)); } catch { /* Best effort. */ }
      invalidateSnapshot();
      agents.value = agents.value.filter((entry) => entry.id !== agent.id);
      if (selectedAgent.value?.id === agent.id) {
        clearSelection();
      }
    });
  }

  function dispose() {
    disposed = true;
    operation += 1;
    clearPolling();
  }

  return {
    devices,
    address,
    code,
    deviceName,
    connected,
    hostName,
    info,
    health,
    sessions,
    selectedSession,
    sessionOutput,
    catalog,
    agents,
    selectedAgent,
    agentOutput,
    agentOutputPage,
    inputNeedsReview,
    confirmInputReviewed,
    connectionStatus,
    busy,
    error,
    actionError,
    pollError,
    activeDevice,
    runningSessions,
    runningAgents,
    connect,
    restore,
    clearSelection,
    refresh,
    forget,
    openSession,
    pauseSession: (session?: Session) => sessionAction("pause", session),
    resumeSession: (session?: Session) => sessionAction("resume", session),
    focusSession: (session?: Session) => sessionAction("focus", session),
    inject,
    setWatchdog,
    launchAgent,
    openAgent,
    sendAgentInput,
    resizeAgent,
    interruptAgent: (agent?: AgentSession) => agentAction("interrupt", agent),
    terminateAgent: (agent?: AgentSession) => agentAction("terminate", agent),
    removeAgent,
    dispose,
  };
}
