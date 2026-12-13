// @vitest-environment jsdom
import { createApp, nextTick, type App } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  isNativePlatform: vi.fn(),
  getPlatform: vi.fn(),
  find: vi.fn(),
  checkUpdate: vi.fn(),
  scanPairing: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
  remove: vi.fn(),
  request: vi.fn(),
}));
vi.mock("@capacitor/core", () => ({
  Capacitor: native,
  CapacitorHttp: { request: native.request },
  registerPlugin: (name: string) => {
    if (name === "Companion") return { find: native.find, checkUpdate: native.checkUpdate, scanPairing: native.scanPairing };
    if (name === "Credentials") return { get: native.get, set: native.set, remove: native.remove };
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
  native.set.mockResolvedValue(undefined);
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

function codeInput() {
  const input = root.querySelector<HTMLInputElement>('.form-panel input[autocomplete="one-time-code"]');
  expect(input).not.toBeNull();
  return input!;
}

function addressInput() {
  const input = root.querySelector<HTMLInputElement>('.form-panel input[autocomplete="url"]');
  expect(input).not.toBeNull();
  return input!;
}

function eyeToggle() {
  const button = root.querySelector<HTMLButtonElement>(".secret-toggle");
  expect(button).not.toBeNull();
  return button!;
}

function fill(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openPairing() {
  await click("设置");
  await click("电脑配对");
}

const scan = { address: "http://192.168.1.20:48921", code: "246810", expiresAt: Date.now() + 10 * 60_000 };

it("shows a distinct pairing entry in settings alongside device management", async () => {
  await click("设置");
  const entry = [...root.querySelectorAll("button")].find((item) => item.textContent?.includes("电脑配对"));
  expect(entry).toBeDefined();
  expect(entry!.classList.contains("pairing-entry")).toBe(true);
  expect(root.textContent).toContain("电脑设备");
  entry!.click();
  await nextTick();
  expect(root.querySelector("h1")?.textContent).toBe("电脑设备");
  expect(root.querySelector(".form-panel")).not.toBeNull();
  expect(root.querySelector(".scan-button")?.textContent).toContain("扫码配对");
});

it("masks the pairing code by default and toggles visibility with an accessible eye button", async () => {
  await openPairing();
  const input = codeInput();
  expect(input.type).toBe("password");
  const toggle = eyeToggle();
  expect(toggle.getAttribute("aria-label")).toBe("显示配对码");
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(toggle.type).toBe("button");
  fill(input, "135790");
  toggle.click();
  await nextTick();
  expect(codeInput().type).toBe("text");
  expect(codeInput().value).toBe("135790");
  expect(eyeToggle().getAttribute("aria-label")).toBe("隐藏配对码");
  expect(eyeToggle().getAttribute("aria-pressed")).toBe("true");
  eyeToggle().click();
  await nextTick();
  expect(codeInput().type).toBe("password");
  expect(codeInput().value).toBe("135790");
});

it("hides a revealed code when leaving the page, losing focus, or backgrounding the app", async () => {
  await openPairing();
  fill(codeInput(), "112233");
  eyeToggle().click();
  await nextTick();
  expect(codeInput().type).toBe("text");
  window.dispatchEvent(new Event("blur"));
  await nextTick();
  expect(codeInput().type).toBe("password");

  eyeToggle().click();
  await nextTick();
  expect(codeInput().type).toBe("text");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  document.dispatchEvent(new Event("visibilitychange"));
  await nextTick();
  expect(codeInput().type).toBe("password");
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });

  eyeToggle().click();
  await nextTick();
  expect(codeInput().type).toBe("text");
  await click("设置");
  await click("电脑配对");
  expect(codeInput().type).toBe("password");
  expect(codeInput().value).toBe("112233");
});

it("fills the scanned address before the code, asks for confirmation, and only connects on submit", async () => {
  await openPairing();
  fill(addressInput(), "old-pc");
  fill(codeInput(), "000000");
  await nextTick();
  native.scanPairing.mockResolvedValueOnce(scan);
  await click("扫码配对");
  expect(native.scanPairing).toHaveBeenCalledTimes(1);
  expect(addressInput().value).toBe(scan.address);
  expect(codeInput().value).toBe(scan.code);
  expect(codeInput().type).toBe("password");
  const confirm = root.querySelector(".scan-confirm");
  expect(confirm?.textContent).toContain(scan.address);
  expect(confirm?.textContent).toContain("确认");
  expect(native.request).not.toHaveBeenCalled();
  expect(native.set).not.toHaveBeenCalled();

  native.request.mockImplementation(async ({ url }: { url: string }) => {
    if (url.endsWith("/pair")) return { status: 200, data: { token: "kept-secret", device_id: "phone-1", expires_at: Date.now() + 86_400_000 } };
    if (url.endsWith("/info")) return { status: 200, data: { name: "Studio" } };
    if (url.endsWith("/health")) return { status: 200, data: { ok: true, running: false, dryRun: false, lastPollAtMs: 1 } };
    if (url.endsWith("/sessions")) return { status: 200, data: { sessions: [] } };
    if (url.endsWith("/agents/catalog")) return { status: 200, data: { platform: "linux", defaultCwd: "/work", tools: [] } };
    if (url.endsWith("/agents")) return { status: 200, data: { sessions: [] } };
    throw new Error(`Unexpected request ${url}`);
  });
  await click("配对并连接");
  await vi.waitFor(() => expect(root.querySelector("h1")?.textContent).toBe("控制台"));
  expect(native.request).toHaveBeenCalledWith(expect.objectContaining({
    url: `${scan.address}/remote/v1/pair`,
    data: expect.objectContaining({ code: scan.code }),
  }));
  expect(native.set).toHaveBeenCalledWith({ key: `selbstlauf.token:${scan.address}`, value: "kept-secret" });
  expect(localStorage.getItem("selbstlauf.devices")).toContain(scan.address);
  expect(localStorage.getItem("selbstlauf.devices")).not.toContain("kept-secret");
  expect(root.textContent).not.toContain(scan.code);
});

it("rejects expired QR payloads without touching the form and allows a fresh scan", async () => {
  await openPairing();
  fill(addressInput(), "manual-pc");
  fill(codeInput(), "998877");
  await nextTick();
  native.scanPairing.mockResolvedValueOnce({ ...scan, expiresAt: Date.now() - 1 });
  await click("扫码配对");
  expect(root.textContent).toContain("已过期");
  expect(addressInput().value).toBe("manual-pc");
  expect(codeInput().value).toBe("998877");
  expect(root.querySelector(".scan-confirm")).toBeNull();
  expect(native.request).not.toHaveBeenCalled();
  native.scanPairing.mockResolvedValueOnce(scan);
  await click("扫码配对");
  expect(root.textContent).not.toContain("已过期");
  expect(codeInput().value).toBe(scan.code);
});

it("blocks submitting a scanned code that expired while waiting for confirmation", async () => {
  await openPairing();
  native.scanPairing.mockResolvedValueOnce({ ...scan, expiresAt: Date.now() + 30 });
  await click("扫码配对");
  expect(root.querySelector(".scan-confirm")).not.toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 40));
  await click("配对并连接");
  expect(native.request).not.toHaveBeenCalled();
  expect(root.textContent).toContain("已过期");
});

it("reports invalid QR payloads and keeps manual pairing available", async () => {
  await openPairing();
  native.scanPairing.mockResolvedValueOnce({ address: "not a host\nwith junk", code: "123456", expiresAt: Date.now() + 60_000 });
  await click("扫码配对");
  expect(root.textContent).toContain("地址无效");
  expect(root.querySelector(".scan-confirm")).toBeNull();
  native.scanPairing.mockResolvedValueOnce({ address: scan.address, code: "", expiresAt: Date.now() + 60_000 });
  await click("扫码配对");
  expect(root.textContent).toContain("缺少有效的配对信息");
  fill(addressInput(), scan.address);
  fill(codeInput(), "123456");
  await nextTick();
  expect(root.textContent).not.toContain("缺少有效的配对信息");
});

it("lets the user retry after a cancelled or failed scan", async () => {
  await openPairing();
  native.scanPairing.mockRejectedValueOnce(new Error("cancelled"));
  await click("扫码配对");
  expect(root.textContent).toContain("扫码未完成");
  expect(root.querySelector(".scan-button")?.textContent).toContain("重新扫码");
  expect(native.request).not.toHaveBeenCalled();
  native.scanPairing.mockResolvedValueOnce(scan);
  await click("重新扫码");
  expect(root.textContent).not.toContain("扫码未完成");
  expect(codeInput().value).toBe(scan.code);
});

it("drops the scan confirmation when the user edits the address or code", async () => {
  await openPairing();
  native.scanPairing.mockResolvedValueOnce(scan);
  await click("扫码配对");
  expect(root.querySelector(".scan-confirm")).not.toBeNull();
  fill(codeInput(), "654321");
  await nextTick();
  expect(root.querySelector(".scan-confirm")).toBeNull();
  native.scanPairing.mockResolvedValueOnce(scan);
  await click("扫码配对");
  fill(addressInput(), "another-pc");
  await nextTick();
  expect(root.querySelector(".scan-confirm")).toBeNull();
  expect(codeInput().value).toBe("");
});

it("keeps saved devices manageable and clears a stale scan when picking one", async () => {
  localStorage.setItem("selbstlauf.devices", JSON.stringify([{ address: "http://saved-pc:48921", name: "Saved" }]));
  app.unmount();
  root.remove();
  root = document.createElement("div");
  document.body.append(root);
  app = createApp((await import("../src/App.vue")).default);
  app.mount(root);
  await nextTick();
  await openPairing();
  native.scanPairing.mockResolvedValueOnce(scan);
  await click("扫码配对");
  expect(root.querySelector(".scan-confirm")).not.toBeNull();
  const savedRow = [...root.querySelectorAll<HTMLElement>(".saved-device .list-row")].find((item) => item.textContent?.includes("Saved"));
  expect(savedRow).toBeDefined();
  savedRow!.click();
  await nextTick();
  await nextTick();
  expect(root.querySelector(".scan-confirm")).toBeNull();
  expect(addressInput().value).toBe("http://saved-pc:48921");
  expect(codeInput().value).toBe("");
});
