package dev.diewehmut.companion;

import android.animation.ValueAnimator;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Application;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PathMeasure;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.TextUtils;
import android.text.format.Formatter;
import android.util.DisplayMetrics;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.animation.AccelerateDecelerateInterpolator;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.LinearInterpolator;
import android.view.animation.OvershootInterpolator;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.core.content.FileProvider;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InterruptedIOException;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.DigestOutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.net.ssl.HttpsURLConnection;

/** User-initiated updates from the public Android releases of the companion apps. */
public final class GithubUpdater {
    private GithubUpdater() {}

    /** Separate manifest entry so the host app's other FileProvider paths are never needed. */
    public static final class UpdateProvider extends FileProvider {}

    private static final ScheduledExecutorService WORKER = Executors.newSingleThreadScheduledExecutor();
    private static boolean running; // Main thread only.
    private static final String CACHE = "companion-updates";
    private static final int MAX_JSON = 8 * 1024 * 1024;
    private static final int MAX_CHECKSUM = 4096;
    private static final int MAX_APK = 256 * 1024 * 1024;
    // Two decimal places each for minor and patch. Reject aliases and versionCode collisions.
    private static final Pattern TAG = Pattern.compile(
            "android-v(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]?)\\.(0|[1-9][0-9]?)");

    /** May be called from either the UI thread or a native bridge thread. */
    public static void check(Activity activity, String repo) {
        activity.runOnUiThread(() -> {
            if (running || activity.isFinishing() || activity.isDestroyed()) return;
            running = true;
            new Flow(activity, repo).start();
        });
    }

    static final class UpdateException extends IOException {
        private static final long serialVersionUID = 1L;

        UpdateException(String message) { super(message); }
    }

    static final class Release {
        final String version;
        final int code;
        final String fileName;
        final String url;
        final long size;

        Release(String tag, int code, String fileName, String url, long size) {
            this.version = tag.substring("android-v".length());
            this.code = code;
            this.fileName = fileName;
            this.url = url;
            this.size = size;
        }
    }

    private static String repository(String repo) throws UpdateException {
        if (!Arrays.asList("Orchester", "Entwurf", "Sandkasten", "Selbstlauf").contains(repo)) {
            throw new UpdateException("无法识别此应用的更新仓库。");
        }
        return "dieWehmut/" + repo;
    }

    static int versionCode(String tag) {
        Matcher m = TAG.matcher(tag);
        if (!m.matches()) return -1;
        long code = Long.parseLong(m.group(1)) * 10000 + Integer.parseInt(m.group(2)) * 100
                + Integer.parseInt(m.group(3));
        return code > 0 && code <= Integer.MAX_VALUE ? (int) code : -1;
    }

    static Release selectRelease(String repo, String json) throws JSONException, UpdateException {
        String base = "https://github.com/" + repository(repo) + "/releases/download/";
        String name = repo + "-Android.apk";
        JSONArray releases = new JSONArray(json);
        Release best = null;
        for (int i = 0; i < releases.length(); i++) {
            JSONObject release = releases.optJSONObject(i);
            if (release == null || !Boolean.FALSE.equals(release.opt("draft"))
                    || !Boolean.FALSE.equals(release.opt("prerelease"))) continue;
            String tag = release.optString("tag_name");
            int code = versionCode(tag);
            if (code < 0 || (best != null && code <= best.code)) continue;

            JSONArray assets = release.optJSONArray("assets");
            if (assets == null) continue;
            // Bind both downloads to this exact repository and tag, never an arbitrary URL in JSON.
            String url = base + tag + "/" + name;
            long size = assetSize(assets, name, url, MAX_APK);
            if (size > 0 && assetSize(assets, name + ".sha256", url + ".sha256", MAX_CHECKSUM) > 0) {
                best = new Release(tag, code, name, url, size);
            }
        }
        if (best == null) throw new UpdateException("未找到包含安装包和校验文件的 Android 正式版。");
        return best;
    }

    private static long assetSize(JSONArray assets, String name, String url, int limit) {
        long size = -1;
        for (int i = 0; i < assets.length(); i++) {
            JSONObject asset = assets.optJSONObject(i);
            if (asset == null || !name.equals(asset.optString("name"))) continue;
            if (size != -1 || !url.equals(asset.optString("browser_download_url"))
                    || !"uploaded".equals(asset.optString("state", "uploaded"))) return -1;
            size = asset.optLong("size", -1);
            if (size <= 0 || size > limit) return -1;
        }
        return size;
    }

    static byte[] checksum(String text, String fileName) throws UpdateException {
        // GNU sha256sum writes two spaces for text files and a space plus '*' for binary files.
        if (!text.matches("[0-9a-fA-F]{64} [ *]" + Pattern.quote(fileName) + "(?:\\r?\\n)?")) {
            throw new UpdateException("校验文件格式或安装包名称有误，已停止更新。");
        }
        byte[] bytes = new byte[32];
        for (int i = 0; i < bytes.length; i++) {
            bytes[i] = (byte) Integer.parseInt(text.substring(2 * i, 2 * i + 2), 16);
        }
        return bytes;
    }

    static URI redirect(URI from, String location) throws UpdateException {
        if (location != null && !location.isEmpty()) {
            try {
                URI to = from.resolve(location);
                String host = to.getHost();
                if ("https".equalsIgnoreCase(to.getScheme()) && to.getUserInfo() == null
                        && (to.getPort() == -1 || to.getPort() == 443)
                        && ("github.com".equalsIgnoreCase(host)
                        || "release-assets.githubusercontent.com".equalsIgnoreCase(host)
                        || "objects.githubusercontent.com".equalsIgnoreCase(host)
                        || "github-releases.githubusercontent.com".equalsIgnoreCase(host))) {
                    return to;
                }
            } catch (IllegalArgumentException ignored) {
                // Malformed Location headers fail closed, just like off-site redirects.
            }
        }
        throw new UpdateException("GitHub 返回了不受信任的下载地址。");
    }

    interface Progress {
        void report(long bytes) throws IOException;
    }

    static void copy(InputStream input, OutputStream output, long limit, long expected, Progress progress)
            throws IOException {
        byte[] buffer = new byte[64 * 1024];
        long total = 0;
        int read;
        while ((read = input.read(buffer)) != -1) {
            total += read;
            if (total > limit || (expected > 0 && total > expected)) {
                throw new UpdateException("下载文件大小超出限制。");
            }
            output.write(buffer, 0, read);
            progress.report(total);
        }
        if (total == 0 || (expected > 0 && total != expected)) {
            throw new UpdateException("下载文件不完整，请重试。");
        }
    }

    private static void get(String url, OutputStream output, int limit, long expected, Progress progress)
            throws IOException {
        URI uri = URI.create(url);
        boolean api = "api.github.com".equals(uri.getHost());
        for (int hops = 0; hops <= 5; hops++) {
            progress.report(0);
            HttpsURLConnection connection = (HttpsURLConnection) uri.toURL().openConnection();
            try {
                connection.setRequestMethod("GET");
                connection.setInstanceFollowRedirects(false);
                connection.setUseCaches(false);
                connection.setConnectTimeout(15000);
                connection.setReadTimeout(30000);
                connection.setRequestProperty("User-Agent", "Android-Companion-Updater");
                connection.setRequestProperty("Accept-Encoding", "identity");
                if (api) connection.setRequestProperty("Accept", "application/vnd.github+json");
                int status = connection.getResponseCode();
                if (!api && (status == 301 || status == 302 || status == 303 || status == 307 || status == 308)) {
                    uri = redirect(uri, connection.getHeaderField("Location"));
                    continue;
                }
                if (status == 403 || status == 429) {
                    throw new UpdateException("GitHub 暂时限制了访问，请稍后重试。");
                }
                if (status != 200) throw new UpdateException("GitHub 请求失败（HTTP " + status + "）。");
                long length = connection.getContentLengthLong();
                if (length > limit || (length >= 0 && expected > 0 && length != expected)) {
                    throw new UpdateException("下载文件大小异常，已停止更新。");
                }
                try (InputStream input = connection.getInputStream()) {
                    copy(input, output, limit, expected > 0 ? expected : length, progress);
                }
                return;
            } finally {
                connection.disconnect();
            }
        }
        throw new UpdateException("GitHub 下载重定向次数过多。");
    }

    private static final Client GITHUB = GithubUpdater::get;

    /** The transport is replaceable in offline tests without changing the trusted URLs. */
    interface Client {
        void fetch(String url, OutputStream output, int limit, long expected, Progress progress) throws IOException;

        default String text(String url, int limit, Progress progress) throws IOException {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            fetch(url, out, limit, -1, progress);
            return new String(out.toByteArray(), StandardCharsets.UTF_8);
        }

        default Release latest(String repo, Progress progress) throws IOException, JSONException {
            String url = "https://api.github.com/repos/" + repository(repo) + "/releases?per_page=50";
            return selectRelease(repo, text(url, MAX_JSON, progress));
        }

        default File download(Release release, File directory, Progress progress)
                throws IOException, NoSuchAlgorithmException {
            String sum = text(release.url + ".sha256", MAX_CHECKSUM, ignored -> progress.report(0));
            byte[] expected = checksum(sum, release.fileName);
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            File file = File.createTempFile("update-", ".apk", directory);
            boolean verified = false;
            try {
                try (DigestOutputStream out = new DigestOutputStream(new FileOutputStream(file), digest)) {
                    fetch(release.url, out, MAX_APK, release.size, progress);
                }
                if (file.length() != release.size || !MessageDigest.isEqual(digest.digest(), expected)) {
                    throw new UpdateException("安装包 SHA-256 校验失败，请重新下载。");
                }
                verified = true;
                return file;
            } finally {
                if (!verified) delete(file);
            }
        }
    }

    static final class Apk {
        final String packageName;
        final String version;
        final long code;
        final Set<String> signers;

        Apk(String packageName, String version, long code, String... certificates) {
            this.packageName = packageName;
            this.version = version;
            this.code = code;
            this.signers = new HashSet<>(Arrays.asList(certificates));
        }
    }

    @SuppressWarnings("deprecation")
    private static int signingFlags() {
        return Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES
                : PackageManager.GET_SIGNATURES;
    }

    @SuppressWarnings("deprecation")
    private static Apk identity(PackageInfo info) throws UpdateException {
        if (info == null) throw new UpdateException("无法读取安装包，请检查文件是否完整。");
        long code = info.versionCode;
        Signature[] signatures;
        if (Build.VERSION.SDK_INT >= 28) {
            code = info.getLongVersionCode();
            // Only the current signers count. A shared certificate in the history is insufficient.
            signatures = info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
        } else {
            signatures = info.signatures;
        }
        if (signatures == null || signatures.length == 0) throw new UpdateException("无法读取安装包签名。");
        String[] signers = new String[signatures.length];
        for (int i = 0; i < signatures.length; i++) {
            if (signatures[i] == null) throw new UpdateException("签名证书无效。");
            signers[i] = signatures[i].toCharsString();
        }
        return new Apk(info.packageName, info.versionName, code, signers);
    }

    static void verify(Release release, Apk installed, Apk candidate) throws UpdateException {
        if (!installed.packageName.equals(candidate.packageName)) {
            throw new UpdateException("安装包与当前应用的包名不符，已停止更新。");
        }
        if (candidate.code <= installed.code || candidate.code != release.code
                || !release.version.equals(candidate.version)) {
            throw new UpdateException("安装包版本与发布信息不符或未高于当前版本，已停止更新。");
        }
        if (candidate.signers.isEmpty() || candidate.signers.contains("")
                || !candidate.signers.equals(installed.signers)) {
            throw new UpdateException("安装包签名与当前应用不一致，已停止更新。请使用相同签名的版本。");
        }
    }

    private static void delete(File file) {
        if (file != null && !file.delete() && file.exists()) {
            Log.w("GithubUpdater", "无法清理更新缓存。");
        }
    }

    private interface Step {
        void run() throws Exception;
    }

    /** One foreground interaction. All file operations run serially, including cancellation cleanup. */
    private static final class Flow implements Application.ActivityLifecycleCallbacks {
        final Activity activity;
        final String repo;
        final File directory;
        AlertDialog dialog;
        Ui ui;
        File file;
        volatile boolean closed;
        boolean resumed = true;
        boolean pendingInstall;

        Flow(Activity activity, String repo) {
            this.activity = activity;
            this.repo = repo;
            this.directory = new File(activity.getCacheDir(), CACHE);
        }

        void start() {
            activity.getApplication().registerActivityLifecycleCallbacks(this);
            progress("检查更新", "正在查询 GitHub 上的 Android 正式版…", true);
            background("检查更新失败", () -> {
                // Clean up after a previous process was killed during installation or download.
                File[] old = directory.listFiles((dir, name) -> name.startsWith("update-") && name.endsWith(".apk"));
                if (old != null) for (File apk : old) delete(apk);
                Apk installed = installed();
                Release release = GITHUB.latest(repo, bytes -> checkCancelled());
                post(() -> {
                    if (release.code <= installed.code) {
                        ui.success("已是最新版本", "当前版本 " + installed.version + "，无需更新。",
                                new Action("知道了", true, Flow.this::close));
                    } else {
                        ui.discovery("发现新版本 " + release.version,
                                "当前版本 " + installed.version + "\n从 GitHub 下载 "
                                        + Formatter.formatFileSize(activity, release.size)
                                        + "，校验通过后由系统确认覆盖安装，保留应用数据。",
                                new Action("下载更新", true, () -> beginDownload(release)),
                                new Action("暂不更新", false, Flow.this::close));
                    }
                });
            });
        }

        private Apk installed() throws PackageManager.NameNotFoundException, UpdateException {
            return identity(activity.getPackageManager().getPackageInfo(activity.getPackageName(), signingFlags()));
        }

        private void beginDownload(Release release) {
            ProgressView bar = progress("下载更新 " + release.version, "正在获取校验文件…", true);
            background("更新失败", () -> {
                if (!directory.isDirectory() && !directory.mkdirs()) {
                    throw new UpdateException("无法创建更新目录，请检查可用存储空间。");
                }
                file = GITHUB.download(release, directory, new Progress() {
                    int lastPercent = -1;
                    @Override public void report(long bytes) throws IOException {
                        checkCancelled();
                        int percent = (int) (bytes * 100 / release.size);
                        if (percent > lastPercent) {
                            lastPercent = percent;
                            post(() -> {
                                if (percent > 0) {
                                    bar.setIndeterminate(false);
                                    bar.setProgressSmooth(percent);
                                    if (percent == 100) {
                                        bar.setIndeterminate(true);
                                        ui.updateText("正在校验安装包和签名…");
                                    } else {
                                        ui.updateText("正在下载 " + percent + "%");
                                    }
                                }
                            });
                        }
                    }
                });
                checkCancelled();
                PackageInfo archive = activity.getPackageManager().getPackageArchiveInfo(
                        file.getAbsolutePath(), signingFlags());
                verify(release, installed(), identity(archive));
                post(this::install);
            });
        }

        private void background(String title, Step step) {
            WORKER.execute(() -> {
                try {
                    checkCancelled();
                    step.run();
                } catch (Exception error) {
                    discard();
                    if (closed) return;
                    String detail;
                    if (error instanceof UpdateException) detail = error.getMessage();
                    else if (error instanceof JSONException) detail = "无法解析 GitHub 发布信息，请稍后再试。";
                    else if (error instanceof IOException) detail = "请检查网络连接和可用存储空间，然后重试。";
                    else detail = "无法读取或验证应用信息，请稍后再试。";
                    post(() -> ui.error(title, detail, new Action("知道了", true, Flow.this::close)));
                }
            });
        }

        private void checkCancelled() throws InterruptedIOException {
            if (closed) throw new InterruptedIOException();
        }

        private void post(Runnable action) {
            activity.runOnUiThread(() -> {
                if (closed) return;
                if (activity.isFinishing() || activity.isDestroyed()) close();
                else action.run();
            });
        }

        /** Shows a card dialog, keeping the platform window open/close animation. */
        private void show(DialogSpec spec) {
            if (dialog != null) {
                dialog.setOnCancelListener(null);
                dialog.setOnDismissListener(null);
                dialog.dismiss();
            }
            if (ui != null) ui.stop();
            dialog = new AlertDialog.Builder(activity).create();
            dialog.setCanceledOnTouchOutside(false);
            dialog.setOnCancelListener(d -> close());
            // Route BACK through close() so the card exit and the platform window animation both play.
            dialog.setOnKeyListener((d, keyCode, event) -> {
                if (keyCode == KeyEvent.KEYCODE_BACK && event.getAction() == KeyEvent.ACTION_UP) {
                    close();
                    return true;
                }
                return false;
            });
            ui = new Ui(this, spec);
            dialog.setView(ui.root);
            dialog.show();
            Window window = dialog.getWindow();
            if (window != null) {
                window.setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(Color.TRANSPARENT));
                window.setDimAmount(spec.error ? 0.5f : 0.42f);
                int avail = activity.getResources().getDisplayMetrics().widthPixels - dp(32);
                window.setLayout(Math.min(dp(400), avail), ViewGroup.LayoutParams.WRAP_CONTENT);
            }
            ui.enter(spec);
        }

        private ProgressView progress(String title, String text, boolean indeterminate) {
            show(new DialogSpec(title, text, DialogSpec.Kind.PROGRESS, indeterminate,
                    new Action("取消", false, Flow.this::close)));
            return ui.bar;
        }

        private int dp(int value) {
            return Math.round(value * activity.getResources().getDisplayMetrics().density);
        }

        @SuppressWarnings("deprecation")
        private boolean allowed() {
            if (Build.VERSION.SDK_INT >= 26) return activity.getPackageManager().canRequestPackageInstalls();
            return Settings.Global.getInt(activity.getContentResolver(), Settings.Global.INSTALL_NON_MARKET_APPS, 0) == 1;
        }

        private void openSettings() {
            Intent settings = Build.VERSION.SDK_INT >= 26
                    ? new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName()))
                    : new Intent(Settings.ACTION_SECURITY_SETTINGS);
            try {
                activity.startActivity(settings);
                pendingInstall = true;
            } catch (RuntimeException error) {
                ui.info("请手动授权", "请在系统设置中允许安装未知来源的应用，再返回此处继续安装。",
                        new Action("继续安装", true, this::install),
                        new Action("取消", false, Flow.this::close));
            }
        }

        @SuppressWarnings("deprecation")
        private void install() {
            if (!resumed) {
                pendingInstall = true;
                return;
            }
            try {
                if (!allowed()) {
                    String setting = Build.VERSION.SDK_INT >= 26 ? "允许此来源安装应用" : "安全设置中的「未知来源」";
                    ui.info("需要安装权限", "安装包已通过校验。请开启" + setting + "，返回后将继续安装。",
                            new Action("前往设置", true, this::openSettings),
                            new Action("取消", false, Flow.this::close));
                    return;
                }
                if (!file.isFile()) {
                    ui.error("安装包已失效", "请重新检查更新并下载。", new Action("知道了", true, Flow.this::close));
                    return;
                }
                Uri uri = FileProvider.getUriForFile(activity, activity.getPackageName() + ".companion.update", file);
                Intent installer = new Intent(Intent.ACTION_INSTALL_PACKAGE)
                        .setDataAndType(uri, "application/vnd.android.package-archive")
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                activity.startActivity(installer);
                // The installer can open the content URI asynchronously after startActivity returns.
                File handedOff = file;
                file = null;
                WORKER.schedule(() -> delete(handedOff), 1, TimeUnit.HOURS);
                close();
            } catch (RuntimeException error) {
                WORKER.execute(this::discard);
                ui.error("无法启动安装", "请检查系统安装程序和安装未知应用权限，然后重试。",
                        new Action("知道了", true, Flow.this::close));
            }
        }

        private void discard() {
            delete(file);
            file = null;
        }

        private void close() {
            if (closed) return;
            closed = true;
            running = false;
            activity.getApplication().unregisterActivityLifecycleCallbacks(this);
            if (dialog != null) {
                dialog.setOnCancelListener(null);
                AlertDialog closing = dialog;
                dialog = null;
                if (ui != null && !activity.isFinishing() && !activity.isDestroyed()) {
                    // Fade the card first, then dismiss so the system window exit animation still runs.
                    ui.exit(closing::dismiss);
                } else {
                    if (ui != null) ui.stop();
                    closing.dismiss();
                }
                ui = null;
            }
            WORKER.execute(this::discard);
        }

        @Override public void onActivityResumed(Activity a) {
            if (a != activity || closed) return;
            resumed = true;
            if (pendingInstall) {
                pendingInstall = false;
                install();
            }
        }

        @Override public void onActivityPaused(Activity a) {
            if (a == activity) resumed = false;
        }

        @Override public void onActivityDestroyed(Activity a) {
            if (a == activity) close();
        }

        @Override public void onActivityCreated(Activity a, Bundle state) {}
        @Override public void onActivityStarted(Activity a) {}
        @Override public void onActivityStopped(Activity a) {}
        @Override public void onActivitySaveInstanceState(Activity a, Bundle state) {}
    }

    /** A card button. The flow supplies the exact label and action; the UI never rewrites them. */
    private static final class Action {
        final String label;
        final boolean primary;
        final Runnable run;

        Action(String label, boolean primary, Runnable run) {
            this.label = label;
            this.primary = primary;
            this.run = run;
        }
    }

    private static final class DialogSpec {
        enum Kind { PROGRESS, DISCOVERY, SUCCESS, ERROR, INFO }

        final String title;
        final String text;
        final Kind kind;
        final boolean indeterminate;
        final boolean error;
        final Action[] actions;

        DialogSpec(String title, String text, Kind kind, boolean indeterminate, Action... actions) {
            this.title = title;
            this.text = text;
            this.kind = kind;
            this.indeterminate = indeterminate;
            this.error = kind == Kind.ERROR;
            this.actions = actions;
        }
    }

    private static int withAlpha(int color, int alpha) {
        return (color & 0x00FFFFFF) | (alpha << 24);
    }

    /**
     * Card-style dialog content built from framework views only, so all four companion apps can
     * share it without resources, AndroidX widgets or an application class. Colors follow the
     * host theme accent and the system night mode; motion honours the animator duration scale.
     */
    private static final class Ui {
        final Flow flow;
        final Activity activity;
        final boolean night;
        final boolean reducedMotion;
        final ScrollView root;
        final TextView titleView;
        final TextView body;
        final LinearLayout buttonsView;
        final IconView icon;
        ProgressView bar;
        private final ArrayList<View> animated = new ArrayList<>();
        private final int tone;

        Ui(Flow flow, DialogSpec spec) {
            this.flow = flow;
            this.activity = flow.activity;
            night = (activity.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                    == Configuration.UI_MODE_NIGHT_YES;
            reducedMotion = Settings.Global.getFloat(activity.getContentResolver(),
                    Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f;
            int accent = accent();
            tone = spec.kind == DialogSpec.Kind.ERROR ? (night ? 0xFFF28B82 : 0xFFB3261E)
                    : spec.kind == DialogSpec.Kind.SUCCESS ? (night ? 0xFF81C995 : 0xFF1E8E3E) : accent;
            int surface = night ? 0xFF20242B : 0xFFFFFFFF;
            int onSurface = night ? 0xFFE8EAF0 : 0xFF1B1D21;
            int onSurfaceVariant = night ? 0xFFAEB4BF : 0xFF4A4E57;
            int outline = night ? 0x1FFFFFFF : 0x14000000;

            DisplayMetrics dm = activity.getResources().getDisplayMetrics();
            boolean landscape = activity.getResources().getConfiguration().orientation == Configuration.ORIENTATION_LANDSCAPE;
            boolean compact = landscape && dm.heightPixels < dp(430);
            boolean stack = dm.widthPixels < dp(360) || compact;
            int pad = dp(compact ? 16 : 22);

            LinearLayout card = new LinearLayout(activity);
            card.setOrientation(LinearLayout.VERTICAL);
            card.setPadding(pad, pad, pad, dp(compact ? 14 : 18));

            LinearLayout header = new LinearLayout(activity);
            header.setOrientation(LinearLayout.HORIZONTAL);
            header.setGravity(Gravity.CENTER_VERTICAL);
            int iconSize = dp(compact ? 36 : 44);
            icon = new IconView(activity, spec.kind, tone, night, reducedMotion);
            icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            header.addView(icon, new LinearLayout.LayoutParams(iconSize, iconSize));
            titleView = new TextView(activity);
            titleView.setText(spec.title);
            titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, compact ? 17 : 19);
            titleView.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            titleView.setTextColor(onSurface);
            titleView.setMaxLines(2);
            titleView.setEllipsize(TextUtils.TruncateAt.END);
            titleView.setPadding(dp(14), 0, 0, 0);
            header.addView(titleView, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            card.addView(header, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            body = new TextView(activity);
            body.setText(spec.text);
            body.setTextSize(TypedValue.COMPLEX_UNIT_SP, compact ? 14 : 15);
            body.setTextColor(onSurfaceVariant);
            body.setLineSpacing(dp(3), 1f);
            body.setPadding(0, dp(compact ? 10 : 14), 0, 0);
            if (spec.kind == DialogSpec.Kind.PROGRESS) {
                body.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            }
            card.addView(body, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            if (spec.kind == DialogSpec.Kind.PROGRESS) {
                bar = new ProgressView(activity, tone, night, reducedMotion);
                bar.icon = icon;
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(6));
                lp.topMargin = dp(compact ? 12 : 16);
                card.addView(bar, lp);
                bar.setIndeterminate(spec.indeterminate);
            }

            buttonsView = new LinearLayout(activity);
            buttonsView.setOrientation(stack ? LinearLayout.VERTICAL : LinearLayout.HORIZONTAL);
            buttonsView.setGravity(stack ? Gravity.CENTER_HORIZONTAL : Gravity.END);
            LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            bp.topMargin = dp(compact ? 14 : 20);
            ArrayList<TextView> built = new ArrayList<>();
            for (Action action : spec.actions) built.add(button(action, stack));
            if (stack) {
                // Primary first on narrow or short screens so the main action stays reachable.
                for (TextView v : built) if (((Action) v.getTag()).primary) addButton(v, true);
                for (TextView v : built) if (!((Action) v.getTag()).primary) addButton(v, true);
            } else {
                for (TextView v : built) if (!((Action) v.getTag()).primary) addButton(v, false);
                for (TextView v : built) if (((Action) v.getTag()).primary) addButton(v, false);
            }
            card.addView(buttonsView, bp);

            root = new ScrollView(activity);
            root.setFillViewport(true);
            root.setVerticalScrollBarEnabled(false);
            root.setOverScrollMode(View.OVER_SCROLL_NEVER);
            GradientDrawable background = new GradientDrawable();
            background.setColor(surface);
            background.setCornerRadius(dp(22));
            background.setStroke(Math.max(1, dp(1) / 2), outline);
            root.setBackground(background);
            root.setElevation(dp(10));
            root.setClipToOutline(true);
            root.addView(card, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

            animated.add(titleView);
            animated.add(body);
            animated.add(buttonsView);
            animated.add(icon);
            if (bar != null) animated.add(bar);
        }

        private void addButton(TextView v, boolean stack) {
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    stack ? ViewGroup.LayoutParams.MATCH_PARENT : ViewGroup.LayoutParams.WRAP_CONTENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT);
            if (stack) {
                if (buttonsView.getChildCount() > 0) lp.topMargin = dp(8);
            } else if (buttonsView.getChildCount() > 0) {
                lp.leftMargin = dp(10);
            }
            buttonsView.addView(v, lp);
        }

        private TextView button(Action action, boolean stack) {
            TextView v = new TextView(activity);
            v.setTag(action);
            v.setText(action.label);
            v.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
            v.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
            v.setGravity(Gravity.CENTER);
            v.setSingleLine(true);
            v.setEllipsize(TextUtils.TruncateAt.END);
            v.setMinHeight(dp(44));
            v.setPadding(dp(18), dp(10), dp(18), dp(10));
            GradientDrawable shape = new GradientDrawable();
            shape.setCornerRadius(dp(22));
            int ripple;
            if (action.primary) {
                shape.setColor(tone);
                boolean lightTone = luminance(tone) > 150;
                v.setTextColor(lightTone ? 0xFF1B1D21 : 0xFFFFFFFF);
                ripple = lightTone ? 0x26000000 : 0x33FFFFFF;
            } else {
                shape.setColor(Color.TRANSPARENT);
                shape.setStroke(Math.max(1, dp(1)), night ? 0x33FFFFFF : 0x1F000000);
                v.setTextColor(tone);
                ripple = withAlpha(tone, 0x2E);
            }
            GradientDrawable mask = new GradientDrawable();
            mask.setColor(Color.WHITE);
            mask.setCornerRadius(dp(22));
            v.setBackground(new RippleDrawable(ColorStateList.valueOf(ripple), shape, mask));
            v.setClickable(true);
            v.setFocusable(true);
            v.setOnClickListener(view -> {
                view.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
                action.run.run();
            });
            if (!reducedMotion) {
                v.setOnTouchListener((view, event) -> {
                    switch (event.getActionMasked()) {
                        case MotionEvent.ACTION_DOWN:
                            view.animate().scaleX(0.97f).scaleY(0.97f).setDuration(110)
                                    .setInterpolator(new DecelerateInterpolator()).start();
                            break;
                        case MotionEvent.ACTION_UP:
                        case MotionEvent.ACTION_CANCEL:
                            view.animate().scaleX(1f).scaleY(1f).setDuration(160)
                                    .setInterpolator(new DecelerateInterpolator()).start();
                            break;
                    }
                    return false;
                });
            }
            animated.add(v);
            return v;
        }

        void success(String title, String text, Action... actions) {
            flow.show(new DialogSpec(title, text, DialogSpec.Kind.SUCCESS, false, actions));
        }

        void error(String title, String text, Action... actions) {
            flow.show(new DialogSpec(title, text, DialogSpec.Kind.ERROR, false, actions));
        }

        void info(String title, String text, Action... actions) {
            flow.show(new DialogSpec(title, text, DialogSpec.Kind.INFO, false, actions));
        }

        void discovery(String title, String text, Action... actions) {
            flow.show(new DialogSpec(title, text, DialogSpec.Kind.DISCOVERY, false, actions));
        }

        void updateText(String text) {
            body.setText(text);
        }

        void enter(DialogSpec spec) {
            icon.startReveal(spec.kind == DialogSpec.Kind.ERROR, spec.kind == DialogSpec.Kind.SUCCESS);
            if (reducedMotion) return;
            root.setAlpha(0f);
            root.setTranslationY(dp(14));
            root.setScaleX(0.96f);
            root.setScaleY(0.96f);
            root.animate().alpha(1f).translationY(0f).scaleX(1f).scaleY(1f)
                    .setDuration(230).setInterpolator(new DecelerateInterpolator()).start();
            View[] stagger = {titleView, body, buttonsView};
            for (int i = 0; i < stagger.length; i++) {
                stagger[i].setAlpha(0f);
                stagger[i].animate().alpha(1f).setStartDelay(60 + i * 45L).setDuration(200)
                        .setInterpolator(new DecelerateInterpolator()).start();
            }
        }

        /** Fades the card, then dismisses so the platform window exit animation still plays. */
        void exit(Runnable done) {
            icon.stop();
            if (bar != null) bar.stop();
            if (reducedMotion) {
                done.run();
                return;
            }
            boolean[] fired = new boolean[1];
            Runnable once = () -> {
                if (!fired[0]) {
                    fired[0] = true;
                    done.run();
                }
            };
            root.postDelayed(once, 260);
            root.animate().alpha(0f).translationY(dp(10)).scaleX(0.97f).scaleY(0.97f)
                    .setDuration(150).setInterpolator(new AccelerateDecelerateInterpolator())
                    .withEndAction(once).start();
        }

        void stop() {
            icon.stop();
            if (bar != null) bar.stop();
            root.animate().cancel();
            for (View v : animated) v.animate().cancel();
        }

        private int accent() {
            TypedValue tv = new TypedValue();
            int id = activity.getResources().getIdentifier("colorAccent", "attr", activity.getPackageName());
            if (id != 0 && activity.getTheme().resolveAttribute(id, tv, true)
                    && tv.type >= TypedValue.TYPE_FIRST_COLOR_INT && tv.type <= TypedValue.TYPE_LAST_COLOR_INT) {
                return tv.data;
            }
            if (activity.getTheme().resolveAttribute(android.R.attr.colorAccent, tv, true)
                    && tv.type >= TypedValue.TYPE_FIRST_COLOR_INT && tv.type <= TypedValue.TYPE_LAST_COLOR_INT) {
                return tv.data;
            }
            return night ? 0xFF8AB4F8 : 0xFF1A73E8;
        }

        private static int luminance(int color) {
            return (int) (0.299f * Color.red(color) + 0.587f * Color.green(color) + 0.114f * Color.blue(color));
        }

        private int dp(float value) {
            return Math.round(value * activity.getResources().getDisplayMetrics().density);
        }
    }

    /** Circular badge whose glyph is revealed with a trimmed-path draw, plus a progress ring. */
    private static final class IconView extends View {
        private final Paint fill = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint stroke = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Paint ring = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final Path glyph;
        private final Path drawn = new Path();
        private final PathMeasure measure = new PathMeasure();
        private final RectF arc = new RectF();
        private final DialogSpec.Kind kind;
        private final int tone;
        private final boolean night;
        private final boolean reducedMotion;
        private final float[] contourLengths;
        private final float totalLength;
        private float reveal;
        private float progress;
        private float spin;
        private boolean indeterminate;
        private ValueAnimator revealAnim;
        private ValueAnimator spinAnim;
        private ValueAnimator progressAnim;
        private ValueAnimator shakeAnim;

        IconView(Context context, DialogSpec.Kind kind, int tone, boolean night, boolean reducedMotion) {
            super(context);
            this.kind = kind;
            this.tone = tone;
            this.night = night;
            this.reducedMotion = reducedMotion;
            glyph = glyphFor(kind);
            ArrayList<Float> lengths = new ArrayList<>();
            float total = 0;
            measure.setPath(glyph, false);
            do {
                float length = measure.getLength();
                lengths.add(length);
                total += length;
            } while (measure.nextContour());
            contourLengths = new float[lengths.size()];
            for (int i = 0; i < contourLengths.length; i++) contourLengths[i] = lengths.get(i);
            totalLength = total;
            stroke.setStyle(Paint.Style.STROKE);
            stroke.setStrokeCap(Paint.Cap.ROUND);
            stroke.setStrokeJoin(Paint.Join.ROUND);
            ring.setStyle(Paint.Style.STROKE);
            ring.setStrokeCap(Paint.Cap.ROUND);
        }

        private static Path glyphFor(DialogSpec.Kind kind) {
            Path p = new Path();
            switch (kind) {
                case PROGRESS:
                case DISCOVERY:
                    p.moveTo(0, -0.62f); p.lineTo(0, 0.26f);
                    p.moveTo(-0.34f, -0.06f); p.lineTo(0, 0.3f); p.lineTo(0.34f, -0.06f);
                    p.moveTo(-0.6f, 0.46f); p.lineTo(-0.6f, 0.64f); p.lineTo(0.6f, 0.64f); p.lineTo(0.6f, 0.46f);
                    break;
                case SUCCESS:
                    p.moveTo(-0.5f, 0.04f); p.lineTo(-0.12f, 0.42f); p.lineTo(0.56f, -0.34f);
                    break;
                case ERROR:
                    p.moveTo(0, -0.56f); p.lineTo(0, 0.16f);
                    break;
                case INFO:
                    p.moveTo(0, -0.62f);
                    p.cubicTo(0.24f, -0.5f, 0.44f, -0.44f, 0.58f, -0.42f);
                    p.cubicTo(0.58f, 0.06f, 0.42f, 0.42f, 0, 0.64f);
                    p.cubicTo(-0.42f, 0.42f, -0.58f, 0.06f, -0.58f, -0.42f);
                    p.cubicTo(-0.44f, -0.44f, -0.24f, -0.5f, 0, -0.62f);
                    p.close();
                    p.moveTo(-0.22f, 0f); p.lineTo(-0.05f, 0.18f); p.lineTo(0.26f, -0.16f);
                    break;
            }
            return p;
        }

        void startReveal(boolean shake, boolean pop) {
            if (reducedMotion) {
                reveal = 1f;
                if (kind == DialogSpec.Kind.PROGRESS && indeterminate) startSpin();
                invalidate();
                return;
            }
            revealAnim = ValueAnimator.ofFloat(0f, 1f);
            revealAnim.setDuration(kind == DialogSpec.Kind.SUCCESS ? 380 : 300);
            revealAnim.setStartDelay(80);
            revealAnim.setInterpolator(new DecelerateInterpolator());
            revealAnim.addUpdateListener(a -> {
                reveal = (float) a.getAnimatedValue();
                invalidate();
            });
            revealAnim.start();
            if (pop) {
                setScaleX(0.85f);
                setScaleY(0.85f);
                animate().scaleX(1f).scaleY(1f).setDuration(320).setInterpolator(new OvershootInterpolator()).start();
            }
            if (shake) {
                shakeAnim = ValueAnimator.ofFloat(0f, 1f);
                shakeAnim.setDuration(320);
                shakeAnim.setStartDelay(140);
                shakeAnim.addUpdateListener(a -> {
                    float t = (float) a.getAnimatedValue();
                    setTranslationX(dp(4) * (float) Math.sin(t * Math.PI * 3) * (1 - t));
                });
                shakeAnim.start();
            }
            if (kind == DialogSpec.Kind.PROGRESS && indeterminate) startSpin();
        }

        void setIndeterminate(boolean value) {
            if (indeterminate == value) return;
            indeterminate = value;
            if (value) startSpin();
            else stopSpin();
            invalidate();
        }

        void setProgress(float fraction) {
            if (reducedMotion) {
                progress = fraction;
                invalidate();
                return;
            }
            if (progressAnim != null) progressAnim.cancel();
            progressAnim = ValueAnimator.ofFloat(progress, fraction);
            progressAnim.setDuration(260);
            progressAnim.setInterpolator(new DecelerateInterpolator());
            progressAnim.addUpdateListener(a -> {
                progress = (float) a.getAnimatedValue();
                invalidate();
            });
            progressAnim.start();
        }

        private void startSpin() {
            stopSpin();
            if (reducedMotion) {
                spin = 0.25f;
                invalidate();
                return;
            }
            spinAnim = ValueAnimator.ofFloat(0f, 1f);
            spinAnim.setDuration(1200);
            spinAnim.setRepeatCount(ValueAnimator.INFINITE);
            spinAnim.setInterpolator(new LinearInterpolator());
            spinAnim.addUpdateListener(a -> {
                spin = (float) a.getAnimatedValue();
                invalidate();
            });
            spinAnim.start();
        }

        private void stopSpin() {
            if (spinAnim != null) {
                spinAnim.cancel();
                spinAnim = null;
            }
        }

        void stop() {
            if (revealAnim != null) revealAnim.cancel();
            if (progressAnim != null) progressAnim.cancel();
            if (shakeAnim != null) shakeAnim.cancel();
            stopSpin();
            setTranslationX(0f);
        }

        @Override protected void onDraw(Canvas canvas) {
            float cx = getWidth() / 2f;
            float cy = getHeight() / 2f;
            float radius = Math.min(cx, cy);
            if (radius <= 0) return;
            fill.setStyle(Paint.Style.FILL);
            fill.setColor(withAlpha(tone, night ? 0x2E : 0x1F));
            canvas.drawCircle(cx, cy, radius, fill);
            float ringWidth = dp(2);
            ring.setStrokeWidth(ringWidth);
            arc.set(cx - radius + ringWidth, cy - radius + ringWidth, cx + radius - ringWidth, cy + radius - ringWidth);
            if (kind == DialogSpec.Kind.PROGRESS) {
                ring.setColor(withAlpha(tone, 0x33));
                canvas.drawArc(arc, 0, 360, false, ring);
                ring.setColor(tone);
                if (indeterminate) {
                    float sweep = 30 + 240 * (0.5f - 0.5f * (float) Math.cos(spin * 2 * Math.PI));
                    canvas.drawArc(arc, spin * 360 - 90, sweep, false, ring);
                } else if (progress > 0) {
                    canvas.drawArc(arc, -90, 360 * progress, false, ring);
                }
            } else {
                ring.setColor(withAlpha(tone, 0x59));
                canvas.drawArc(arc, 0, 360, false, ring);
            }
            float scale = radius * 0.52f;
            stroke.setColor(tone);
            stroke.setStrokeWidth(dp(2.2f) / scale);
            canvas.save();
            canvas.translate(cx, cy);
            canvas.scale(scale, scale);
            drawTrimmed(canvas, reveal);
            canvas.restore();
            if (kind == DialogSpec.Kind.ERROR && reveal > 0.8f) {
                int alpha = (int) (255 * Math.min(1f, (reveal - 0.8f) / 0.2f));
                fill.setColor(withAlpha(tone, alpha));
                canvas.drawCircle(cx, cy + 0.5f * scale, dp(1.8f), fill);
            }
        }

        private void drawTrimmed(Canvas canvas, float fraction) {
            if (fraction <= 0 || totalLength <= 0) return;
            float budget = totalLength * Math.min(1f, fraction);
            measure.setPath(glyph, false);
            for (float length : contourLengths) {
                float take = Math.min(length, budget);
                if (take > 0) {
                    drawn.reset();
                    measure.getSegment(0, take, drawn, true);
                    drawn.rLineTo(0, 0);
                    canvas.drawPath(drawn, stroke);
                }
                budget -= take;
                if (budget <= 0) break;
                if (!measure.nextContour()) break;
            }
        }

        private int dp(float value) {
            return Math.round(value * getResources().getDisplayMetrics().density);
        }
    }

    /** Rounded track with a smoothly eased fill, or a sliding segment while the size is unknown. */
    private static final class ProgressView extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final int tone;
        private final boolean night;
        private final boolean reducedMotion;
        IconView icon;
        private boolean indeterminate;
        private float shown;
        private float phase;
        private ValueAnimator slide;
        private ValueAnimator smooth;

        ProgressView(Context context, int tone, boolean night, boolean reducedMotion) {
            super(context);
            this.tone = tone;
            this.night = night;
            this.reducedMotion = reducedMotion;
        }

        void setIndeterminate(boolean value) {
            if (indeterminate == value) return;
            indeterminate = value;
            if (icon != null) icon.setIndeterminate(value);
            if (value) startSlide();
            else stopSlide();
            invalidate();
        }

        void setProgressSmooth(int percent) {
            float target = Math.max(0f, Math.min(1f, percent / 100f));
            if (reducedMotion) {
                shown = target;
                if (icon != null) icon.setProgress(shown);
                invalidate();
                return;
            }
            if (smooth != null) smooth.cancel();
            smooth = ValueAnimator.ofFloat(shown, target);
            smooth.setDuration(260);
            smooth.setInterpolator(new DecelerateInterpolator());
            smooth.addUpdateListener(a -> {
                shown = (float) a.getAnimatedValue();
                if (icon != null) icon.setProgress(shown);
                invalidate();
            });
            smooth.start();
        }

        private void startSlide() {
            stopSlide();
            if (reducedMotion) {
                phase = 0.35f;
                invalidate();
                return;
            }
            slide = ValueAnimator.ofFloat(0f, 1f);
            slide.setDuration(1100);
            slide.setRepeatCount(ValueAnimator.INFINITE);
            slide.setInterpolator(new AccelerateDecelerateInterpolator());
            slide.addUpdateListener(a -> {
                phase = (float) a.getAnimatedValue();
                invalidate();
            });
            slide.start();
        }

        private void stopSlide() {
            if (slide != null) {
                slide.cancel();
                slide = null;
            }
        }

        void stop() {
            stopSlide();
            if (smooth != null) smooth.cancel();
        }

        @Override protected void onDraw(Canvas canvas) {
            int width = getWidth();
            int height = getHeight();
            if (width <= 0 || height <= 0) return;
            float radius = height / 2f;
            paint.setColor(night ? 0x24FFFFFF : 0x14000000);
            canvas.drawRoundRect(0, 0, width, height, radius, radius, paint);
            paint.setColor(tone);
            if (indeterminate) {
                float segment = width * 0.32f;
                float x = (width + segment) * phase - segment;
                float left = Math.max(0, x);
                float right = Math.min(width, x + segment);
                if (right > left) canvas.drawRoundRect(left, 0, right, height, radius, radius, paint);
            } else if (shown > 0) {
                canvas.drawRoundRect(0, 0, width * shown, height, radius, radius, paint);
            }
        }
    }
}
