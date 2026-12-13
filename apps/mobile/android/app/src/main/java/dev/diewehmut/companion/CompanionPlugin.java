package dev.diewehmut.companion;

import android.app.Activity;
import android.content.Context;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.concurrent.atomic.AtomicBoolean;

/** Only the installed package selects the release feed and the network service. */
@CapacitorPlugin(name = "Companion")
public final class CompanionPlugin extends Plugin {
    private final AtomicBoolean searching = new AtomicBoolean();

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
}
