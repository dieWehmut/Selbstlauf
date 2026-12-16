// @vitest-environment jsdom
import { createApp, defineComponent, h, nextTick, type App as VueApp } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../src/App.vue";
import type { RemoteClient } from "../src/client";
import { useRemoteControl } from "../src/composables/use-remote-control";

vi.mock("../src/composables/use-remote-control", () => ({ useRemoteControl: vi.fn() }));
vi.mock("../src/components/TerminalView.vue", () => ({
  default: defineComponent({
    props: ["history"],
    setup: (props) => () => h("section", { "aria-label": "终端输出" }, props.history),
  }),
}));

let app: VueApp | undefined;

afterEach(() => {
  app?.unmount();
  app = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

function host(address: string, name: string, defaultCwd: string) {
  const state = { defaultCwd };
  const request = vi.fn(async (path: string): Promise<unknown> => {
    if (path === "/info") return { name };
    if (path === "/health") return { ok: true, running: false, dryRun: false, lastPollAtMs: 2 };
    if (path === "/sessions") return { sessions: [] };
    if (path === "/agents") return { sessions: [] };
    if (path === "/agents/catalog") {
      return {
        platform: "linux",
        defaultCwd: state.defaultCwd,
        tools: [{ id: "codex", label: "Codex", command: "codex", available: true }],
      };
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  return { state, client: { address, request } as unknown as RemoteClient };
}

async function mountApp() {
  const first = host("http://first:48921", "First", "/first-default");
  const second = host("http://second:48921", "Second", "/second-default");
  const clients = new Map([
    ["http://first:48921", first.client],
    ["http://second:48921", second.client],
  ]);
  const { useRemoteControl: createRemoteControl } = await vi.importActual<typeof import("../src/composables/use-remote-control")>("../src/composables/use-remote-control");
  const control = createRemoteControl({
    clientFactory: (address) => clients.get(address)!,
    credentialStore: {
      get: async () => ({ value: "saved-token" }),
      set: async () => undefined,
      remove: async () => undefined,
    },
    storage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined },
    schedule: () => 1 as unknown as ReturnType<typeof setTimeout>,
    cancelSchedule: () => undefined,
  });
  vi.spyOn(control, "restore").mockResolvedValue(true);
  vi.mocked(useRemoteControl).mockReturnValue(control);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  vi.spyOn(history, "back").mockImplementation(() => undefined);
  const root = document.createElement("div");
  document.body.append(root);
  app = createApp(App);
  app.mount(root);
  await nextTick();
  return { control, root, first, second };
}

async function openAgents(root: HTMLElement) {
  const button = [...root.querySelectorAll("button")].find((item) => item.textContent?.trim() === "智能体");
  expect(button).toBeDefined();
  button!.click();
  await nextTick();
}

function cwdInput(root: HTMLElement) {
  const input = root.querySelector<HTMLInputElement>('input[placeholder*="C:"]');
  expect(input).not.toBeNull();
  return input!;
}

function fill(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("launch working directory defaults", () => {
  it("replaces the default working directory with the newly connected computer's default", async () => {
    const { control, root } = await mountApp();
    expect(await control.connect({ address: "http://first:48921", name: "First" })).toBe(true);
    await nextTick();
    await openAgents(root);
    expect(cwdInput(root).value).toBe("/first-default");

    expect(await control.connect({ address: "http://second:48921", name: "Second" })).toBe(true);
    await nextTick();
    await nextTick();
    expect(cwdInput(root).value).toBe("/second-default");
  });

  it("refreshes an untouched default on reconnect and heartbeat but preserves user edits", async () => {
    const { control, root, first } = await mountApp();
    const device = { address: "http://first:48921", name: "First" };
    expect(await control.connect(device)).toBe(true);
    await nextTick();
    await openAgents(root);
    expect(cwdInput(root).value).toBe("/first-default");

    first.state.defaultCwd = "/first-updated";
    expect(await control.connect(device)).toBe(true);
    await nextTick();
    await nextTick();
    expect(cwdInput(root).value).toBe("/first-updated");

    await control.refresh();
    await nextTick();
    expect(cwdInput(root).value).toBe("/first-updated");

    fill(cwdInput(root), "/user/project");
    await nextTick();
    first.state.defaultCwd = "/first-changed-again";
    expect(await control.connect(device)).toBe(true);
    await nextTick();
    await nextTick();
    await control.refresh();
    await nextTick();
    expect(cwdInput(root).value).toBe("/user/project");
  });
});
