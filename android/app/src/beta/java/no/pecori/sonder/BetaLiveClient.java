package no.pecori.sonder;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.webkit.WebViewCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;

/** A beta-only session stays bundled unless the restricted bridge and relay both work. */
public final class BetaLiveClient extends BridgeWebViewClient implements AutoCloseable {
    private static final int MAX_ASSET_BYTES = 32 * 1024 * 1024;
    private static final AtomicBoolean SUPPRESS_NEXT_START = new AtomicBoolean(false);
    private final Bridge bridge;
    private final WebView webView;
    private final int relayPort;
    private final int apiPort;
    private final String capability;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ScheduledExecutorService poller = Executors.newSingleThreadScheduledExecutor();
    private final AtomicBoolean started = new AtomicBoolean(false);
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final AtomicLong generation = new AtomicLong(0);
    private volatile boolean live;
    private volatile long revision = -1;

    private BetaLiveClient(Bridge bridge, WebView webView, int relayPort, int apiPort, String capability) {
        super(bridge);
        this.bridge = bridge;
        this.webView = webView;
        this.relayPort = relayPort;
        this.apiPort = apiPort;
        this.capability = capability;
    }

    public static BetaLiveClient installIfConfigured(Context context, Bridge bridge) {
        if (SUPPRESS_NEXT_START.getAndSet(false)) return null;
        if (bridge == null || bridge.getWebView() == null) return null;
        File config = new File(context.getFilesDir(), "sonder-beta-live.json");
        if (!config.isFile() || config.length() < 2 || config.length() > 2048) return null;
        boolean guarded = false;
        try (InputStream input = new FileInputStream(config)) {
            byte[] bytes = readLimited(input, 2048);
            JSONObject json = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
            int relay = json.getInt("relayPort");
            int api = json.getInt("apiPort");
            String capability = json.getString("capability");
            if (json.getInt("version") != 1 || relay < 1024 || relay > 65535 || api < 1024 || api > 65535
                    || relay == api || !capability.matches("[a-f0-9]{64}")) return null;
            SharedPreferences preferences = context.getSharedPreferences("CapacitorStorage", Context.MODE_PRIVATE);
            String origin = preferences.getString("sonder-server-origin", "");
            String token = preferences.getString("sonder-auth-token", "");
            if (token != null && !token.isEmpty()) return null;
            if (origin != null && !origin.isEmpty() && !origin.equals("http://127.0.0.1:" + api)) return null;
            WebView view = bridge.getWebView();
            if (!BetaBridgeGate.ready(bridge, view)) return null;
            guarded = BetaRestrictedBridge.install(context, bridge, view, json.optBoolean("fixtureBridgeFailure", false),
                    () -> recoverBundle(context));
            if (!guarded) return null;
            BetaLiveClient client = new BetaLiveClient(bridge, view, relay, api, capability);
            WebViewCompat.addWebMessageListener(view, "sonderBetaProbe", Collections.singleton("https://localhost"),
                    (messageView, message, sourceOrigin, isMainFrame, reply) -> {
                        if (messageView == view && isMainFrame && appOrigin(sourceOrigin) && "ready".equals(message.getData())) {
                            client.startAfterProbe();
                        }
                    });
            bridge.setWebViewClient(client);
            // A newly registered listener is injected on the next navigation.
            view.post(() -> view.loadUrl("https://localhost/"));
            return client;
        } catch (Exception | LinkageError error) {
            if (guarded) recoverBundle(context);
            return null;
        }
    }

    private static void recoverBundle(Context context) {
        if (!(context instanceof Activity)) return;
        SUPPRESS_NEXT_START.set(true);
        Activity activity = (Activity) context;
        activity.runOnUiThread(activity::recreate);
    }

    private static boolean appOrigin(Uri uri) {
        return uri != null && "https".equals(uri.getScheme()) && "localhost".equals(uri.getHost())
                && uri.getUserInfo() == null && (uri.getPort() == -1 || uri.getPort() == 443);
    }

    private boolean testApiOrigin(Uri uri) {
        return uri != null && "http".equals(uri.getScheme()) && "127.0.0.1".equals(uri.getHost())
                && uri.getUserInfo() == null && uri.getPort() == apiPort;
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        return !appOrigin(request.getUrl());
    }

    @SuppressWarnings("deprecation")
    @Override
    public boolean shouldOverrideUrlLoading(WebView view, String url) {
        return !appOrigin(Uri.parse(url));
    }

    @Override
    public void onPageFinished(WebView view, String url) {
        super.onPageFinished(view, url);
        if (!live) probeBundledBridge();
    }

    private void probeBundledBridge() {
        if (closed.get() || started.get() || !appOrigin(Uri.parse(webView.getUrl() == null ? "" : webView.getUrl()))
                || webView.getProgress() != 100 || !BetaBridgeGate.ready(bridge, webView)) return;
        webView.evaluateJavascript("(async()=>{try{if(!(window.Capacitor && window.Capacitor.isNativePlatform && "
                + "window.Capacitor.isNativePlatform() && window.androidBridge && "
                + "typeof window.androidBridge.postMessage === 'function' && window.sonderBetaProbe && "
                + "!window.CapacitorHttpAndroidInterface && !window.CapacitorCookiesAndroidInterface && "
                + "!localStorage.getItem('sonder-auth-token') && (!localStorage.getItem('sonder-server-origin') || "
                + "localStorage.getItem('sonder-server-origin') === 'http://127.0.0.1:" + apiPort + "'))) return; "
                + "const app=await window.Capacitor.nativePromise('App','getInfo',{}); "
                + "if (!app || app.id !== 'no.pecori.sonder.beta') return; let denied=false; "
                + "try {await Promise.race([window.Capacitor.nativePromise('CapacitorHttp','get',{url:'http://127.0.0.1:9/'}), "
                + "new Promise((_,reject)=>setTimeout(()=>reject({}),3000))]);} "
                + "catch(e){denied=e && e.code === 'SONDER_LIVE_DENIED';} if (!denied) return; "
                + "if ('serviceWorker' in navigator && (navigator.serviceWorker.controller || "
                + "(await navigator.serviceWorker.getRegistrations()).length)) return; "
                + "window.sonderBetaProbe.postMessage('ready');}catch(_){}})()", null);
    }

    private void startAfterProbe() {
        if (closed.get() || !appOrigin(Uri.parse(webView.getUrl() == null ? "" : webView.getUrl()))
                || !BetaBridgeGate.ready(bridge, webView) || !started.compareAndSet(false, true)) return;
        try { poller.scheduleWithFixedDelay(this::poll, 0, 1, TimeUnit.SECONDS); }
        catch (RuntimeException error) { fallback(); }
    }

    private void poll() {
        try {
            HttpURLConnection connection = connect("/__sonder_beta__/revision");
            long next;
            try (InputStream input = connection.getInputStream()) {
                JSONObject json = new JSONObject(new String(readLimited(input, 1024), StandardCharsets.UTF_8));
                next = json.getLong("revision");
                if (next < 0) throw new IllegalStateException();
            } finally {
                connection.disconnect();
            }
            boolean first = false;
            boolean changed = false;
            synchronized (this) {
                if (closed.get()) return;
                if (!live) {
                    revision = next;
                    generation.incrementAndGet();
                    live = true;
                    first = true;
                } else if (next != revision) {
                    revision = next;
                    changed = true;
                }
            }
            if (first) {
                main.post(() -> { if (!closed.get() && live) webView.loadUrl("https://localhost/"); });
            } else if (changed) {
                main.post(() -> { if (!closed.get() && live) webView.reload(); });
            }
        } catch (Exception error) {
            fallback();
        }
    }

    private HttpURLConnection connect(String resource) throws Exception {
        URL target = new URL("http://127.0.0.1:" + relayPort + resource);
        HttpURLConnection connection = (HttpURLConnection) target.openConnection(Proxy.NO_PROXY);
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(3000);
        connection.setReadTimeout(5000);
        connection.setRequestProperty("X-Sonder-Beta-Session", capability);
        if (connection.getResponseCode() != 200) {
            connection.disconnect();
            throw new IllegalStateException();
        }
        return connection;
    }

    private static byte[] readLimited(InputStream input, int limit) throws Exception {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        int read;
        while ((read = input.read(buffer)) != -1) {
            if (output.size() + read > limit) throw new IllegalStateException();
            output.write(buffer, 0, read);
        }
        return output.toByteArray();
    }

    private WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", new HashMap<>(),
                new ByteArrayInputStream(new byte[0]));
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        if (!live) return super.shouldInterceptRequest(view, request);
        Uri uri = request.getUrl();
        if (!appOrigin(uri)) return testApiOrigin(uri) ? null : blocked();
        String path = uri.getPath() == null ? "/" : uri.getPath();
        if (path.startsWith(Bridge.CAPACITOR_FILE_START) || path.startsWith(Bridge.CAPACITOR_CONTENT_START)) {
            return super.shouldInterceptRequest(view, request);
        }
        if (path.startsWith(Bridge.CAPACITOR_HTTP_INTERCEPTOR_START)) {
            String target = uri.getQueryParameter(Bridge.CAPACITOR_HTTP_INTERCEPTOR_URL_PARAM);
            return target != null && testApiOrigin(Uri.parse(target)) ? super.shouldInterceptRequest(view, request) : blocked();
        }
        if (!"GET".equals(request.getMethod()) && !"HEAD".equals(request.getMethod())) return blocked();
        long current = generation.get();
        String resource = uri.getEncodedPath();
        if (resource == null || resource.isEmpty()) resource = "/";
        if (uri.getEncodedQuery() != null) resource += "?" + uri.getEncodedQuery();
        try {
            HttpURLConnection connection = connect(resource);
            String type = connection.getContentType();
            byte[] content;
            try (InputStream input = connection.getInputStream()) {
                content = readLimited(input, MAX_ASSET_BYTES);
            } finally {
                connection.disconnect();
            }
            if (!live || current != generation.get()) return blocked();
            String mime = type == null ? "application/octet-stream" : type.split(";", 2)[0].trim();
            if (!mime.matches("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")) mime = "application/octet-stream";
            String encoding = mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") ? "utf-8" : null;
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store");
            String api = "http://127.0.0.1:" + apiPort;
            headers.put("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; "
                    + "style-src 'self' 'unsafe-inline'; connect-src 'self' " + api + "; img-src 'self' data: blob: " + api
                    + "; media-src 'self' blob: " + api + "; frame-src 'none'; object-src 'none'; base-uri 'self'");
            return new WebResourceResponse(mime, encoding, 200, "OK", headers, new ByteArrayInputStream(content));
        } catch (Exception error) {
            fallback();
            return blocked();
        }
    }

    private void fallback() {
        synchronized (this) {
            if (!closed.compareAndSet(false, true)) return;
            live = false;
            generation.incrementAndGet();
        }
        poller.shutdownNow();
        main.post(() -> recoverBundle(bridge.getActivity()));
    }

    @Override
    public void close() {
        synchronized (this) {
            closed.set(true);
            live = false;
            generation.incrementAndGet();
        }
        poller.shutdownNow();
        main.removeCallbacksAndMessages(null);
        try { WebViewCompat.removeWebMessageListener(webView, "sonderBetaProbe"); }
        catch (RuntimeException | LinkageError ignored) { /* live content is already disabled */ }
    }
}
