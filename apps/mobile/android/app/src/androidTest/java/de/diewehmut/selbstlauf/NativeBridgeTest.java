package de.diewehmut.selbstlauf;

import static org.junit.Assert.*;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.SystemClock;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.lifecycle.Lifecycle;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;
import org.junit.BeforeClass;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Exercises the installed WebView bridge, Android Keystore and native HTTP stack. */
@RunWith(AndroidJUnit4.class)
public class NativeBridgeTest {
    private static final String KEY = "native-qa-device";
    private static final String OTHER_KEY = "native-qa-other-device";
    private static final String TOKEN = "native-qa-only-token-not-a-real-credential";
    private static final long UI_WAIT_MS = 60000;
    private static final long DEFAULT_SCRIPT_TIMEOUT_MS = 10000;
    private static final String CONNECTED = "document.querySelector('.connection-badge')?.dataset.status === 'connected'";
    private static final String TERMINAL_ID = "document.querySelector('.terminal-output')?.dataset.agentId";
    private static final String TERMINAL_ROWS = "Array.from(document.querySelectorAll('.xterm-accessibility-tree [role=listitem]'))";

    @BeforeClass
    public static void isolateWebView() {
        // A normal launch auto-connects to the last computer. Never load that
        // profile, including for tests that only exercise the native bridge.
        org.junit.Assume.assumeTrue("WebView profile isolation requires API 28+", android.os.Build.VERSION.SDK_INT >= 28);
        android.webkit.WebView.setDataDirectorySuffix("selbstlauf_native_qa");
    }

    @Test
    public void themeChangesAllSurfacesAndSurvivesActivityRecreation() throws Exception {
        try (ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            awaitBridge(app);
            String previous = evaluate(app, "localStorage.getItem('selbstlauf.theme')");
            try {
                evaluate(app, "document.querySelectorAll('nav button')[3].click()");
                awaitThemeButtons(app);
                evaluate(app, "document.querySelectorAll('.theme-option')[2].click()");
                assertEquals("\"sea\"", evaluate(app, "document.documentElement.dataset.theme"));
                assertEquals("\"#0e181a\"", evaluate(app, "getComputedStyle(document.documentElement).getPropertyValue('--bg').trim()"));
                assertEquals("\"sea\"", evaluate(app, "localStorage.getItem('selbstlauf.theme')"));
                assertEquals("\"function\"", evaluate(app, "typeof window.selbstlaufNavigateBack"));
                InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK);
                await(app, "document.querySelector('h1')?.textContent === '设置'");
                app.recreate();
                awaitBridge(app);
                assertEquals("\"sea\"", evaluate(app, "document.documentElement.dataset.theme"));
            } finally {
                // Preserve the original navigation failure if Android closed
                // the Activity; cleanup must not replace it with an NPE.
                if (app.getState() != Lifecycle.State.DESTROYED) {
                    evaluate(app, previous.equals("null") ? "localStorage.removeItem('selbstlauf.theme')" : "localStorage.setItem('selbstlauf.theme'," + previous + ")");
                }
            }
        }
    }

    private void awaitThemeButtons(ActivityScenario<MainActivity> app) throws Exception {
        long deadline = SystemClock.elapsedRealtime() + 10000;
        while (SystemClock.elapsedRealtime() < deadline) {
            if (evaluate(app, "document.querySelectorAll('.theme-option').length").equals("6")) return;
            // Navigate using the rendered theme entry, independent of its palette label.
            evaluate(app, "Array.from(document.querySelectorAll('.list-row')).find(button => button.textContent.includes('选择你的配色'))?.click()");
            SystemClock.sleep(100);
        }
        fail("Theme page did not render six choices");
    }

    @Test
    public void credentialsSurviveRecreationAndAreEncryptedAtRest() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        assertEquals("de.diewehmut.selbstlauf", context.getPackageName());
        SharedPreferences preferences = context.getSharedPreferences("remote_credentials", Context.MODE_PRIVATE);
        try (ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            awaitBridge(app);
            assertEquals("true", evaluate(app, "document.querySelector('nav[aria-label=主导航]') !== null"));
            call(app, "Capacitor.Plugins.Credentials.set({key:" + JSONObject.quote(KEY) + ",value:" + JSONObject.quote(TOKEN) + "})");
            String encrypted = preferences.getString(KEY, null);
            assertNotNull(encrypted);
            assertFalse(encrypted.contains(TOKEN));
            assertTrue("Stored record has nonce and ciphertext", encrypted.contains(":"));

            app.recreate();
            awaitBridge(app);
            assertEquals(TOKEN, call(app, "Capacitor.Plugins.Credentials.get({key:" + JSONObject.quote(KEY) + "})").getString("value"));

            // AES-GCM associated data must bind a credential to its device key.
            assertTrue(preferences.edit().putString(OTHER_KEY, encrypted).commit());
            JSONObject result = call(app, "Capacitor.Plugins.Credentials.get({key:" + JSONObject.quote(OTHER_KEY) + "})"
                + ".then(() => ({rejected:false}), () => ({rejected:true}))");
            assertTrue("Moving ciphertext to another device must fail", result.getBoolean("rejected"));

            call(app, "Capacitor.Plugins.Credentials.remove({key:" + JSONObject.quote(KEY) + "})");
            assertTrue(call(app, "Capacitor.Plugins.Credentials.get({key:" + JSONObject.quote(KEY) + "})").isNull("value"));
            assertFalse(preferences.contains(KEY));
        } finally {
            assertTrue(preferences.edit().remove(KEY).remove(OTHER_KEY).commit());
        }
    }

    @Test
    public void nativeHttpCanReachCleartextServerWithBearerHeaderWithoutCors() throws Exception {
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
             ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            server.setSoTimeout(30000);
            FutureTask<String> request = new FutureTask<>(() -> {
                try (Socket socket = server.accept()) {
                    socket.setSoTimeout(15000);
                    BufferedReader reader = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
                    StringBuilder headers = new StringBuilder();
                    for (String line; (line = reader.readLine()) != null && !line.isEmpty();) {
                        headers.append(line).append('\n');
                    }
                    byte[] body = "{\"device\":\"native-qa\"}".getBytes(StandardCharsets.UTF_8);
                    String response = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: "
                        + body.length + "\r\nConnection: close\r\n\r\n";
                    socket.getOutputStream().write(response.getBytes(StandardCharsets.UTF_8));
                    socket.getOutputStream().write(body);
                    socket.getOutputStream().flush();
                    return headers.toString();
                }
            });
            Thread responder = new Thread(request, "native-qa-http");
            responder.setDaemon(true);
            responder.start();
            awaitBridge(app);
            JSONObject response = call(app, "Capacitor.Plugins.CapacitorHttp.request({method:'GET',url:"
                + JSONObject.quote("http://127.0.0.1:" + server.getLocalPort() + "/remote/v1/info")
                + ",headers:{Authorization:'Bearer native-qa'},connectTimeout:10000,readTimeout:10000})");
            assertEquals(200, response.getInt("status"));
            assertEquals("native-qa", response.getJSONObject("data").getString("device"));
            String headers = request.get(15, TimeUnit.SECONDS);
            assertTrue(headers.startsWith("GET /remote/v1/info HTTP/1.1\n"));
            assertTrue(headers.toLowerCase(java.util.Locale.ROOT).contains("authorization: bearer native-qa\n"));
        }
    }


    @Test
    public void pairedAppControlsDesktopSessionsAndRealShell() throws Exception {
        android.os.Bundle args = InstrumentationRegistry.getArguments();
        String address = args.getString("gateway"), code = args.getString("code");
        org.junit.Assume.assumeTrue("Pass a disposable desktop gateway and code for the native remote journey", address != null && code != null);
        assertTrue("Use the isolated loopback backend", address.matches("http://127\\.0\\.0\\.1:[0-9]{1,5}"));
        assertTrue("Pass a six-digit pairing code", code.matches("[0-9]{6}"));
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        SharedPreferences preferences = context.getSharedPreferences("remote_credentials", Context.MODE_PRIVATE);
        String testKey = "selbstlauf.token:" + address;
        assertFalse("This gateway has an existing credential. Use a dedicated test emulator.", preferences.contains(testKey));
        try (ActivityScenario<MainActivity> app = ActivityScenario.launch(MainActivity.class)) {
            awaitBridge(app);
            evaluate(app, "document.querySelectorAll('nav button')[3].click()");
            await(app, "Array.from(document.querySelectorAll('.list-row')).some(e => e.textContent.includes('电脑设备'))");
            click(app, "电脑设备");
            await(app, "document.querySelectorAll('.form-panel input').length === 3");
            InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK);
            await(app, "document.querySelector('h1')?.textContent === '设置'");
            click(app, "电脑设备");
            await(app, "document.querySelectorAll('.form-panel input').length === 3");
            evaluate(app, "let inputs=document.querySelectorAll('.form-panel input'); inputs[0].value=" + JSONObject.quote(address)
                + ";inputs[0].dispatchEvent(new Event('input',{bubbles:true}));inputs[2].value=" + JSONObject.quote(code)
                + ";inputs[2].dispatchEvent(new Event('input',{bubbles:true}));void 0");
            click(app, "配对并连接");
            await(app, CONNECTED + " && document.querySelector('.connection-panel strong')?.textContent === 'Native QA'");
            app.recreate();
            awaitBridge(app);
            await(app, CONNECTED);
            evaluate(app, "document.querySelectorAll('nav button')[1].click()");
            await(app, "document.querySelectorAll('.session-row').length === 1 && document.querySelector('.session-row strong')?.textContent === 'Android 远控验收'");
            evaluate(app, "document.querySelector('.session-row').click()");
            await(app, "document.body.textContent.includes('Android 远控链路已连接')");
            click(app, "暂停");
            await(app, "document.body.textContent.includes('已暂停')");
            app.recreate();
            awaitBridge(app);
            await(app, CONNECTED + " && document.querySelector('h1')?.textContent === '会话详情' && document.body.textContent.includes('已暂停') && document.body.textContent.includes('Android 远控链路已连接')");
            click(app, "继续");
            await(app, "!document.body.textContent.includes('已暂停')");
            InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK);
            await(app, "document.querySelector('h1')?.textContent === '会话'");
            evaluate(app, "document.querySelectorAll('nav button')[2].click()");
            checkComputerTerminals(app);

            // Also retain the phone-launched shell journey. Reopen by ID even
            // though the computer-created windows precede it in the list.
            await(app, "document.querySelector('select') !== null");
            evaluate(app, "let select=document.querySelector('select');select.value='shell';select.dispatchEvent(new Event('change',{bubbles:true}));void 0");
            click(app, "启动");
            awaitLine(app, "QA-phone>");
            String phoneId = evaluate(app, TERMINAL_ID);
            sendCommand(app, "echo SELBSTLAUF_NATIVE_LINK", false);
            awaitLine(app, "SELBSTLAUF_NATIVE_LINK");
            saveScreen("native-terminal.png");
            InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK);
            await(app, "document.querySelector('h1')?.textContent === '智能体'");
            String phoneRow = "Array.from(document.querySelectorAll('.list-row[data-agent-id]')).find(b => b.dataset.agentId === " + phoneId + ")";
            await(app, phoneRow);
            evaluate(app, phoneRow + ".click()");
            awaitLine(app, "SELBSTLAUF_NATIVE_LINK");
            assertEquals(phoneId, evaluate(app, TERMINAL_ID));
            click(app, "结束");
            await(app, "Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim() === '删除' && !b.disabled)");
            click(app, "删除");
            await(app, "document.querySelector('h1')?.textContent === '智能体'");
            evaluate(app, "document.querySelectorAll('nav button')[3].click()");
            click(app, "电脑设备");
            click(app, "从本机移除");
            await(app, "document.querySelector('.connection-badge')?.dataset.status === 'disconnected'");
        } finally {
            // This exact test key was absent before launch. Leave other
            // encrypted records, WebView profiles and app data alone.
            assertTrue(preferences.edit().remove(testKey).commit());
        }
    }

    private void checkComputerTerminals(ActivityScenario<MainActivity> app) throws Exception {
        String rows = "Array.from(document.querySelectorAll('.list-row[data-agent-id]'))";
        await(app, rows + ".length === 2 && " + rows + "[0].querySelector('strong').textContent === 'Native QA B' && "
            + rows + "[1].querySelector('strong').textContent === 'Native QA A'");
        String target = evaluate(app, rows + "[1].dataset.agentId");
        String other = evaluate(app, rows + "[0].dataset.agentId");
        assertNotEquals(other, target);
        evaluate(app, rows + "[1].click()");
        awaitLine(app, "QA-A>");
        assertEquals(target, evaluate(app, TERMINAL_ID));
        sendCommand(app, "./mark", true);
        await(app, "document.querySelector('.connection-badge')?.dataset.status === 'reconnecting' && document.querySelector('.terminal-composer button')?.disabled");
        await(app, CONNECTED);
        awaitLine(app, "QA-A-RUN-1");
        assertEquals(target, evaluate(app, TERMINAL_ID));

        app.recreate();
        awaitBridge(app);
        await(app, CONNECTED);
        awaitLine(app, "QA-A-RUN-1");
        assertEquals(target, evaluate(app, TERMINAL_ID));
        assertEquals("\"\"", evaluate(app, "document.querySelector('textarea[aria-label=终端输入]').value"));
        // This line is computed by Bash from two files in the temporary project.
        // Neither command text nor an echoed keystroke can satisfy the assertion.
        sendCommand(app, "./check", false);
        awaitLine(app, "QA-A-A1-B0");
        assertEquals("1", evaluate(app, TERMINAL_ROWS + ".filter(r => r.textContent.trim() === 'QA-A-RUN-1').length"));
        saveScreen("native-selected-terminal.png");

        backToAgents(app);
        evaluate(app, rows + ".find(b => b.dataset.agentId === " + other + ").click()");
        awaitLine(app, "QA-B>");
        assertEquals(other, evaluate(app, TERMINAL_ID));
        assertEquals("false", evaluate(app, TERMINAL_ROWS + ".some(r => /mark|check|RUN-/.test(r.textContent))"));
        backToAgents(app);
    }

    private void backToAgents(ActivityScenario<MainActivity> app) throws Exception {
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(android.view.KeyEvent.KEYCODE_BACK);
        await(app, "document.querySelector('h1')?.textContent === '智能体' && document.querySelector('.list-row[data-agent-id]')");
    }

    private void awaitLine(ActivityScenario<MainActivity> app, String line) throws Exception {
        await(app, TERMINAL_ROWS + ".some(row => row.textContent.trim() === " + JSONObject.quote(line) + ")");
    }

    private void sendCommand(ActivityScenario<MainActivity> app, String command, boolean doubleTap) throws Exception {
        await(app, "document.querySelector('textarea[aria-label=终端输入]')");
        evaluate(app, "(() => {const field=document.querySelector('textarea[aria-label=终端输入]');field.value=" + JSONObject.quote(command)
            + ";field.dispatchEvent(new Event('input',{bubbles:true}));})()");
        await(app, "document.querySelector('.terminal-composer button:enabled')");
        evaluate(app, "(() => {const button=document.querySelector('.terminal-composer button');button.click();"
            + (doubleTap ? "button.click();" : "") + "})()");
    }

    private void saveScreen(String filename) throws Exception {
        android.graphics.Bitmap bitmap = InstrumentationRegistry.getInstrumentation().getUiAutomation().takeScreenshot();
        assertNotNull("Device screenshot unavailable", bitmap);
        java.io.File destination = new java.io.File(InstrumentationRegistry.getInstrumentation().getTargetContext().getCacheDir(), filename);
        try (java.io.FileOutputStream output = new java.io.FileOutputStream(destination)) {
            assertTrue(bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, output));
        } finally { bitmap.recycle(); }
    }

    private void click(ActivityScenario<MainActivity> app, String label) throws Exception {
        await(app, "Array.from(document.querySelectorAll('button')).some(b => b.textContent.trim().includes(" + JSONObject.quote(label) + ") && !b.disabled)");
        evaluate(app, "Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim().includes(" + JSONObject.quote(label) + ") && !b.disabled).click()");
    }

    private void await(ActivityScenario<MainActivity> app, String expression) throws Exception {
        long deadline = SystemClock.elapsedRealtime() + UI_WAIT_MS;
        while (SystemClock.elapsedRealtime() < deadline) {
            if (evaluate(app, "Boolean(" + expression + ")").equals("true")) return;
            SystemClock.sleep(100);
        }
        fail("Native UI expectation timed out: " + expression + "\n" + evaluate(app, "document.body.textContent"));
    }

    private void awaitBridge(ActivityScenario<MainActivity> app) throws Exception {
        long deadline = SystemClock.elapsedRealtime() + UI_WAIT_MS;
        while (SystemClock.elapsedRealtime() < deadline) {
            if (evaluate(app, "Boolean(window.Capacitor?.Plugins?.Credentials && window.Capacitor?.Plugins?.CapacitorHttp && document.querySelector('#app')?.textContent)").equals("true")) return;
            SystemClock.sleep(100);
        }
        fail("Packaged app did not register its native bridge within 60 seconds");
    }

    private JSONObject call(ActivityScenario<MainActivity> app, String expression) throws Exception {
        evaluate(app, "window.__nativeQaResult = undefined; Promise.resolve().then(() => (" + expression
            + ")).then(value => {window.__nativeQaResult = {ok:true,value:value ?? {}}}, error => {window.__nativeQaResult = {ok:false,error:String(error)}}); void 0");
        long deadline = SystemClock.elapsedRealtime() + UI_WAIT_MS;
        while (SystemClock.elapsedRealtime() < deadline) {
            String result = evaluate(app, "window.__nativeQaResult ?? null");
            if (!result.equals("null")) {
                JSONObject parsed = new JSONObject(result);
                assertTrue("Native bridge rejected: " + parsed.optString("error"), parsed.getBoolean("ok"));
                return parsed.getJSONObject("value");
            }
            SystemClock.sleep(100);
        }
        throw new AssertionError("Native bridge call timed out");
    }

    private long scriptTimeoutMs() {
        String configured = InstrumentationRegistry.getArguments().getString("script_timeout_ms");
        if (configured == null || configured.trim().isEmpty()) return DEFAULT_SCRIPT_TIMEOUT_MS;
        try {
            long timeout = Long.parseLong(configured);
            if (timeout < 1000 || timeout > 120000) throw new NumberFormatException();
            return timeout;
        }
        catch (NumberFormatException error) {
            throw new IllegalArgumentException("script_timeout_ms must be between 1000 and 120000", error);
        }
    }

    private String evaluate(ActivityScenario<MainActivity> app, String script) throws Exception {
        assertNotEquals("Activity was destroyed while evaluating WebView script", Lifecycle.State.DESTROYED, app.getState());
        CountDownLatch completed = new CountDownLatch(1);
        AtomicReference<String> result = new AtomicReference<>();
        app.onActivity(activity -> activity.getBridge().getWebView().evaluateJavascript(script, value -> {
            result.set(value);
            completed.countDown();
        }));
        assertTrue("WebView JavaScript timed out", completed.await(scriptTimeoutMs(), TimeUnit.MILLISECONDS));
        return result.get();
    }
}
