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

function fields() {
  const inputs = root.querySelectorAll<HTMLInputElement>(".form-panel input");
  expect(inputs).toHaveLength(3);
  return { address: inputs[0]!, name: inputs[1]!, code: inputs[2]! };
}

function fill(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

const lan = { name: "Studio", address: "http://192.168.1.2:8080", network: "局域网" };
const vpn = { name: "Laptop", address: "http://100.80.1.3:8080", network: "Tailscale" };

it("keeps edits made during discovery and clears the code only on explicit host selection", async () => {
  let finish!: () => void;
  native.find.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ devices: [lan, vpn] });
  }));
  await click("连接电脑");
  expect(native.find).toHaveBeenCalledWith({ hint: "" });
  const { address, name, code } = fields();
  fill(address, "desk");
  fill(name, "Phone");
  fill(code, "654321");
  await click("检查更新");
  expect(native.checkUpdate).toHaveBeenCalledTimes(1);
  finish();
  await nextTick();
  await nextTick();

  expect(native.find).toHaveBeenCalledTimes(1);
  for (const host of [lan, vpn]) {
    for (const value of Object.values(host)) expect(root.textContent).toContain(value);
  }
  expect(address.value).toBe("desk");
  expect(code.value).toBe("654321");
  await click(vpn.name);
  expect(address.value).toBe(vpn.address);
  expect(name.value).toBe("Phone");
  expect(code.value).toBe("");
  expect(native.get).not.toHaveBeenCalled();
  expect(native.request).not.toHaveBeenCalled();

  root.querySelector<HTMLButtonElement>(".form-panel .primary-button")!.click();
  await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain("配对码"));
  expect(native.request).not.toHaveBeenCalled();
});

it("rediscovers on each visit without sharing a draft or accepting a previous page's results", async () => {
  let finish!: () => void;
  native.find.mockReturnValueOnce(new Promise((resolve) => {
    finish = () => resolve({ devices: [lan] });
  })).mockResolvedValueOnce({ devices: [vpn] });
  await click("连接电脑");
  fill(fields().address, "work-pc");
  fill(fields().code, "123456");
  await click("设置");
  await click("电脑设备");
  finish();
  await nextTick();
  await nextTick();
  expect(native.find.mock.calls).toEqual([[{ hint: "" }], [{ hint: "" }]]);
  expect(fields().address.value).toBe("work-pc");
  expect(fields().code.value).toBe("123456");
  expect(root.textContent).toContain(vpn.address);
  expect(root.textContent).not.toContain(lan.address);
  expect(native.request).not.toHaveBeenCalled();
});

it.each(["192.168.1.20", "http://192.168.1.20:9000", "100.64.1.9", "work-pc"])(
  "uses %s as a hint only on refresh and never submits the form",
  async (hint) => {
    await click("设置");
    await click("电脑设备");
    const { address, code } = fields();
    fill(address, ` ${hint} `);
    fill(code, "123456");
    await nextTick();
    expect(native.find).toHaveBeenCalledTimes(1);
    await click("刷新设备");
    expect(native.find.mock.calls).toEqual([[{ hint: "" }], [{ hint }]]);
    expect(address.value).toBe(` ${hint} `);
    expect(code.value).toBe("123456");
    expect(native.get).not.toHaveBeenCalled();
    expect(native.request).not.toHaveBeenCalled();
    fill(address, "another-pc");
    await nextTick();
    expect(code.value).toBe("");
  },
);

it("allows manual pairing after failed and empty searches", async () => {
  native.find.mockRejectedValueOnce(new Error("offline"));
  await click("连接电脑");
  expect(root.textContent).toContain("查找失败");
  const { address, code } = fields();
  fill(address, lan.address);
  fill(code, "123456");
  await nextTick();
  await click("刷新设备");
  expect(root.textContent).toContain("未发现电脑");
  expect(root.textContent).not.toContain("查找失败");
  native.request.mockResolvedValue({ status: 401 });
  await click("配对并连接");
  expect(native.request).toHaveBeenCalledWith(expect.objectContaining({
    url: `${lan.address}/remote/v1/pair`,
    data: expect.objectContaining({ code: "123456" }),
  }));
});
