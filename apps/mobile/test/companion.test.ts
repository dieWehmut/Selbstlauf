// @vitest-environment jsdom
import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  isNativePlatform: vi.fn(),
  getPlatform: vi.fn(),
  find: vi.fn(),
  checkUpdate: vi.fn(),
  get: vi.fn(),
  request: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({
  Capacitor: native,
  CapacitorHttp: { request: native.request },
  registerPlugin: (name: string) => {
    if (name === "Companion") return { find: native.find, checkUpdate: native.checkUpdate };
    if (name === "Credentials") return { get: native.get };
    throw new Error(`Unexpected plugin ${name}`);
  },
}));

let app: App;
let root: HTMLElement;

beforeEach(async () => {
  vi.resetAllMocks();
  native.isNativePlatform.mockReturnValue(true);
  native.getPlatform.mockReturnValue("android");
  native.find.mockResolvedValue({ devices: [] });
  native.get.mockResolvedValue({ value: null });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  localStorage.clear();
  root = document.createElement("div");
  document.body.append(root);
  app = createApp((await import("../src/App.vue")).default);
  app.mount(root);
  await nextTick();
});

afterEach(() => {
  app.unmount();
  root.remove();
  vi.restoreAllMocks();
});

async function click(text: string) {
  const button = [...root.querySelectorAll("button")].find((item) => item.textContent?.includes(text));
  expect(button, text).toBeDefined();
  button!.click();
  await nextTick();
  await nextTick();
}

it("opens update checks from settings without discovering hosts and lets the user retry", async () => {
  await click("设置");
  native.checkUpdate.mockRejectedValueOnce(new Error("offline"));
  await click("检查更新");
  expect(root.textContent).toContain("无法检查更新");
  await click("检查更新");
  expect(native.checkUpdate).toHaveBeenCalledTimes(2);
  expect(root.textContent).not.toContain("无法检查更新");
  expect(native.find).not.toHaveBeenCalled();
});

it.each(["web", "ios"])("hides native Android controls on %s", async (platform) => {
  native.isNativePlatform.mockReturnValue(platform !== "web");
  native.getPlatform.mockReturnValue(platform);
  await click("设置");
  expect(root.textContent).not.toContain("检查更新");
  await click("电脑设备");
  expect(root.textContent).not.toContain("检查更新");
  expect(root.textContent).not.toContain("刷新设备");
  expect(native.find).not.toHaveBeenCalled();
});
