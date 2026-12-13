package dev.diewehmut.companion;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.zxing.client.android.Intents;
import com.journeyapps.barcodescanner.CaptureActivity;
import com.journeyapps.barcodescanner.ScanIntentResult;
import com.journeyapps.barcodescanner.ScanOptions;
import java.util.concurrent.atomic.AtomicBoolean;

/** Only the installed package selects the release feed and the network service. */
@CapacitorPlugin(name = "Companion")
public final class CompanionPlugin extends Plugin {
    private final AtomicBoolean searching = new AtomicBoolean();
    private final AtomicBoolean scanning = new AtomicBoolean();

    private static String repo(Context context) {
        switch (context.getPackageName()) {
            case "dev.orchester.mobile": return "Orchester";
            case "dev.sandkasten.mobile": return "Sandkasten";
            case "de.diewehmut.selbstlauf": return "Selbstlauf";
            default: throw new IllegalStateException("Unknown Android package");
        }
    }

    @PluginMethod
    public void checkUpdate(PluginCall call) {
        Activity activity = getActivity();
        if (activity == null) { call.reject("应用窗口不可用"); return; }
        activity.runOnUiThread(() -> {
            if (activity.isFinishing() || activity.isDestroyed()) {
                call.reject("请重新打开应用");
                return;
            }
            GithubUpdater.check(activity, repo(activity));
            call.resolve();
        });
    }

    @PluginMethod
    public void find(PluginCall call) {
        if (!searching.compareAndSet(false, true)) {
            call.reject("正在查找设备");
            return;
        }
        final Context context = getContext().getApplicationContext();
        String hint = call.getString("hint", "");
        new Thread(() -> {
            try {
                JSObject result = new JSObject();
                result.put("devices", new JSArray(DeviceDiscovery.find(context, repo(context), hint).toString()));
                call.resolve(result);
            } catch (Exception ignored) {
                call.reject("无法发现设备，请检查网络或输入电脑 IP");
            } finally {
                searching.set(false);
            }
        }, "companion-discovery").start();
    }

    /**
     * The library's CaptureActivity is pinned to sensorLandscape by its own manifest entry.
     * This subclass is declared in the app manifest with fullSensor, so the scanner follows
     * the device orientation, portrait included. The Chinese prompt comes from setPrompt.
     */
    public static final class PairingCaptureActivity extends CaptureActivity {}

    /** Scans the pairing QR shown on the computer. The raw text never leaves this plugin. */
    @PluginMethod
    public void scanPairing(PluginCall call) {
        if (!scanning.compareAndSet(false, true)) {
            call.reject("正在扫码，请先完成当前扫码");
            return;
        }
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
            scanning.set(false);
            call.reject("应用窗口不可用，请手动输入电脑 IP 和配对码");
            return;
        }
        ScanOptions options = new ScanOptions()
            .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setOrientationLocked(false)
            .setBeepEnabled(false)
            .setBarcodeImageEnabled(false)
            .setPrompt("将电脑上的配对二维码放入取景框")
            .setCaptureActivity(PairingCaptureActivity.class);
        Intent intent = options.createScanIntent(activity);
        // Capacitor launches through its own ActivityResultLauncher, so the integrator's
        // fixed REQUEST_CODE never appears in the callback; parsing uses resultCode only.
        try {
            startActivityForResult(call, intent, "pairingScanResult");
        } catch (ActivityNotFoundException missing) {
            scanning.set(false);
            call.reject("无法打开扫码相机，请手动输入电脑 IP 和配对码");
        } catch (RuntimeException launchFailure) {
            scanning.set(false);
            call.reject("无法启动扫码，请手动输入电脑 IP 和配对码");
        }
    }

    @ActivityCallback
    private void pairingScanResult(PluginCall call, androidx.activity.result.ActivityResult result) {
        try {
            if (result == null) {
                finishScan(call, "扫码失败，请手动输入电脑 IP 和配对码");
                return;
            }
            Intent data = result.getData();
            if (result.getResultCode() == Activity.RESULT_CANCELED) {
                if (data != null && data.getBooleanExtra(Intents.Scan.MISSING_CAMERA_PERMISSION, false)) {
                    finishScan(call, "未获得相机权限，请允许相机权限后重试，或手动输入电脑 IP 和配对码");
                } else {
                    finishScan(call, "已取消扫码，请手动输入电脑 IP 和配对码");
                }
                return;
            }
            if (result.getResultCode() != Activity.RESULT_OK || data == null) {
                finishScan(call, "扫码失败，请手动输入电脑 IP 和配对码");
                return;
            }
            ScanIntentResult scanned = ScanIntentResult.parseActivityResult(result.getResultCode(), data);
            String raw = scanned == null ? null : scanned.getContents();
            if (raw == null || raw.isEmpty()) {
                finishScan(call, "未识别到二维码，请手动输入电脑 IP 和配对码");
                return;
            }
            PairingPayload payload;
            try {
                payload = PairingPayload.parse(raw, repo(getContext()));
            } catch (IllegalArgumentException | IllegalStateException invalid) {
                // Fixed messages only. The scanned text and the exception details may
                // contain the pairing code, and Capacitor logs rejection messages.
                finishScan(call, "配对二维码无效或已过期，请在电脑上生成新码，或手动输入电脑 IP 和配对码");
                return;
            }
            JSObject pairing = new JSObject();
            pairing.put("address", payload.address);
            pairing.put("code", payload.code);
            pairing.put("expiresAt", payload.expiresAt);
            if (call != null) call.resolve(pairing);
        } finally {
            scanning.set(false);
        }
    }

    /** Rejects with a fixed message. A restored call may be missing after process death. */
    private static void finishScan(PluginCall call, String message) {
        if (call != null) call.reject(message);
    }
}
