package dev.diewehmut.companion;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Application;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.format.Formatter;
import android.util.Log;
import android.widget.ProgressBar;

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
                        message("已是最新版本", "当前版本 " + installed.version + "，无需更新。");
                    } else {
                        show(new AlertDialog.Builder(activity)
                                .setTitle("发现新版本 " + release.version)
                                .setMessage("当前版本 " + installed.version + "\n从 GitHub 下载 "
                                        + Formatter.formatFileSize(activity, release.size)
                                        + "，校验通过后由系统确认覆盖安装，保留应用数据。")
                                .setPositiveButton("下载更新", (d, w) -> beginDownload(release))
                                .setNegativeButton("暂不更新", (d, w) -> close()));
                    }
                });
            });
        }

        private Apk installed() throws PackageManager.NameNotFoundException, UpdateException {
            return identity(activity.getPackageManager().getPackageInfo(activity.getPackageName(), signingFlags()));
        }

        private void beginDownload(Release release) {
            ProgressBar bar = progress("下载更新 " + release.version, "正在获取校验文件…", false);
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
                                bar.setProgress(percent);
                                if (percent > 0) {
                                    dialog.setMessage(percent == 100 ? "正在校验安装包和签名…" : "正在下载 " + percent + "%");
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
                    post(() -> message(title, detail));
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

        private void show(AlertDialog.Builder builder) {
            if (dialog != null) dialog.dismiss();
            dialog = builder.setOnCancelListener(d -> close()).create();
            dialog.setCanceledOnTouchOutside(false);
            dialog.show();
        }

        private ProgressBar progress(String title, String text, boolean indeterminate) {
            ProgressBar bar = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
            int inset = Math.round(24 * activity.getResources().getDisplayMetrics().density);
            bar.setPadding(inset, 0, inset, inset / 2);
            bar.setMax(100);
            bar.setIndeterminate(indeterminate);
            show(new AlertDialog.Builder(activity).setTitle(title).setMessage(text).setView(bar)
                    .setNegativeButton("取消", (d, w) -> close()));
            return bar;
        }

        private void message(String title, String text) {
            show(new AlertDialog.Builder(activity).setTitle(title).setMessage(text)
                    .setPositiveButton("知道了", (d, w) -> close()));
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
                show(new AlertDialog.Builder(activity).setTitle("请手动授权")
                        .setMessage("请在系统设置中允许安装未知来源的应用，再返回此处继续安装。")
                        .setPositiveButton("继续安装", (d, w) -> install())
                        .setNegativeButton("取消", (d, w) -> close()));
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
                    show(new AlertDialog.Builder(activity).setTitle("需要安装权限")
                            .setMessage("安装包已通过校验。请开启" + setting + "，返回后将继续安装。")
                            .setPositiveButton("前往设置", (d, w) -> openSettings())
                            .setNegativeButton("取消", (d, w) -> close()));
                    return;
                }
                if (!file.isFile()) {
                    message("安装包已失效", "请重新检查更新并下载。");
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
                message("无法启动安装", "请检查系统安装程序和安装未知应用权限，然后重试。");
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
            if (dialog != null) dialog.dismiss();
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
}
