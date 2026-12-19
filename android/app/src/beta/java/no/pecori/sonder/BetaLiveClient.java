package no.pecori.sonder;

import android.content.Context;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.system.Os;
import android.system.OsConstants;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebViewCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileDescriptor;
import java.io.FilterInputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.Locale;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import org.json.JSONObject;

/** The live process serves no bundled files and exits into the normal process on failure. */
public final class BetaLiveClient extends BridgeWebViewClient implements AutoCloseable {
    private static final int MAX_ASSET_BYTES = 32 * 1024 * 1024;
    private static final String ORIGIN = "https://localhost";
    private static final String PROBE = "/__sonder_beta_probe";
    private static final String CONTENT_POLICY = "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; "
            + "style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; "
            + "media-src 'self' blob:; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'";
    // The capability remains in native memory. Even initial relative auth requests go to
    // the disposable API, and no ordinary WebView request can reach its loopback port.
    private static final String FETCH_SHIM = "(()=>{if(location.pathname==='" + PROBE + "')return;"
            + "try{localStorage.setItem('sonder-server-origin',location.origin)}catch(_){}"
            + "const original=window.fetch.bind(window);window.fetch=async(input,init)=>{"
            + "const request=new Request(input,init),url=new URL(request.url);"
            + "if(url.origin!==location.origin||!(url.pathname==='/api'||url.pathname.startsWith('/api/')))"
            + "return original(input,init);"
            + "if(url.pathname.startsWith('/api/media/')&&['GET','HEAD'].includes(request.method)){"
            + "if(request.signal.aborted)throw new DOMException('Aborted','AbortError');"
            + "const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');"
            + "const proxy=new URL('/_capacitor_http_interceptor_',location.origin);proxy.searchParams.set('u',url.href);proxy.searchParams.set('id',id);"
            + "request.signal.addEventListener('abort',()=>{void window.Capacitor.nativePromise('SonderBetaApi','cancel',{id}).catch(()=>{});},{once:true});"
            + "return original(new Request(proxy.href,request));}"
            + "const headers={};request.headers.forEach((value,key)=>{headers[key]=value});"
            + "const body=['GET','HEAD'].includes(request.method)?'':await request.clone().text();"
            + "const result=await window.Capacitor.nativePromise('SonderBetaApi','request',"
            + "{method:request.method,path:url.pathname+url.search,headers,body});"
            + "return new Response([204,205,304].includes(result.status)?null:result.body,"
            + "{status:result.status,headers:result.headers});};})();";
    private final Bridge bridge;
    private final WebView webView;
    private final BetaLiveSessionConfig session;
    private final BetaRestrictedBridge.Installation guard;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ScheduledExecutorService poller = Executors.newSingleThreadScheduledExecutor();
    private final AtomicBoolean started = new AtomicBoolean(false);
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private final AtomicBoolean rendered = new AtomicBoolean(false);
    private final AtomicLong generation = new AtomicLong(0);
    private ScriptHandler shim;
    private volatile boolean live;
    private volatile boolean apiConfirmed;
    private volatile long revision = -1;

    private BetaLiveClient(Bridge bridge, WebView webView, BetaLiveSessionConfig session,
                           BetaRestrictedBridge.Installation guard) {
        super(bridge);
        this.bridge = bridge;
        this.webView = webView;
        this.session = session;
        this.guard = guard;
    }

    public static BetaLiveClient installIfConfigured(Context context, Bridge bridge, BetaLiveSessionConfig session) {
        if (!BetaApplication.isIsolated(session) || bridge == null || bridge.getWebView() == null) return null;
        WebView view = bridge.getWebView();
        if (!BetaBridgeGate.ready(bridge, view)) return null;
        BetaRestrictedBridge.Installation guard = BetaRestrictedBridge.install(context, bridge, view, session);
        if (guard == null) return null;
        BetaLiveClient client = new BetaLiveClient(bridge, view, session, guard);
        try {
            // These settings and the service-worker controller are process-local; the
            // normal bundled process retains its existing file and media behavior.
            view.getSettings().setAllowFileAccess(false);
            view.getSettings().setAllowContentAccess(false);
            ServiceWorkerController workers = ServiceWorkerController.getInstance();
            workers.getServiceWorkerWebSettings().setAllowFileAccess(false);
            workers.getServiceWorkerWebSettings().setAllowContentAccess(false);
            workers.getServiceWorkerWebSettings().setBlockNetworkLoads(true);
            workers.setServiceWorkerClient(new ServiceWorkerClient() {
                @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) { return blocked(); }
            });
            WebViewCompat.addWebMessageListener(view, "sonderBetaProbe", Collections.singleton(ORIGIN),
                    (messageView, message, sourceOrigin, isMainFrame, reply) -> {
                        if (messageView != view || !isMainFrame || !appOrigin(sourceOrigin)
                                || !(ORIGIN + PROBE).equals(view.getUrl())) return;
                        if (!session.fixtureProbeFailure && "ready".equals(message.getData())) client.startAfterProbe();
                        else if (session.fixtureProbeFailure && "fixture-failed".equals(message.getData())) {
                            try (FileOutputStream output = new FileOutputStream(new File(context.getFilesDir(), "sonder-beta-live-probe-fixture"))) {
                                output.write(1);
                            } catch (Exception ignored) { }
                        }
                    });
            WebViewCompat.addWebMessageListener(view, "sonderBetaReady", Collections.singleton(ORIGIN),
                    (messageView, message, sourceOrigin, isMainFrame, reply) -> {
                        if (messageView != view || !isMainFrame || !appOrigin(sourceOrigin)) return;
                        client.markRendered(context, message.getData());
                    });
            client.shim = WebViewCompat.addDocumentStartJavaScript(view, FETCH_SHIM, Collections.singleton(ORIGIN));
            bridge.setWebViewClient(client);
            ((TrackedBridgeWebView) view).releaseInitialLoad();
            client.main.postDelayed(() -> { if (!client.started.get()) client.fallback(); }, 30000);
            // Probe failures and abrupt host death must both leave the live
            // process, including while the bridge probe is still pending.
            client.poller.scheduleWithFixedDelay(client::poll, 0, 1, TimeUnit.SECONDS);
            view.post(() -> view.loadUrl(ORIGIN + PROBE));
            return client;
        } catch (Exception | LinkageError error) {
            client.close();
            return null;
        }
    }

    private static boolean appOrigin(Uri uri) {
        return uri != null && "https".equals(uri.getScheme()) && "localhost".equals(uri.getHost())
                && uri.getUserInfo() == null && (uri.getPort() == -1 || uri.getPort() == 443);
    }

    @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        return !appOrigin(request.getUrl());
    }
    @SuppressWarnings("deprecation")
    @Override public boolean shouldOverrideUrlLoading(WebView view, String url) { return !appOrigin(Uri.parse(url)); }

    @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        fallback();
        return true;
    }

    @Override public void onPageFinished(WebView view, String url) {
        super.onPageFinished(view, url);
        if (!live && (ORIGIN + PROBE).equals(url)) probeGuard();
        else if (live && BetaLivePathPolicy.liveDocument(url, revision)) {
            // A completed navigation alone can precede the first React frame.
            // Confirm the session's actual revision after visible root content.
            view.evaluateJavascript("(()=>{let n=0;const check=()=>{const r=document.getElementById('root');"
                    + "const b=r&&r.getBoundingClientRect();if(r&&r.childElementCount&&b&&b.width>0&&b.height>0){"
                    + "requestAnimationFrame(()=>requestAnimationFrame(()=>window.sonderBetaReady.postMessage('" + revision + "')));"
                    + "}else if(++n<300)setTimeout(check,100);};check();})()", null);
        }
    }

    private static String liveUrl(long value) { return ORIGIN + "/?__sonder_beta_revision=" + value; }

    private void markRendered(Context context, String value) {
        if (closed.get() || !live || !apiConfirmed || rendered.get() || !BetaBridgeGate.ready(bridge, webView)
                || !Long.toString(revision).equals(value) || !BetaLivePathPolicy.liveDocument(webView.getUrl(), revision)) return;
        BetaLiveSessionConfig current = BetaLiveSessionConfig.read(context);
        if (current == null || !current.profileId.equals(session.profileId)
                || !current.capability.equals(session.capability) || current.relayPort != session.relayPort) return;
        FileDescriptor fd = null;
        try {
            File marker = new File(context.getApplicationInfo().dataDir,
                    "files/sonder-beta-live-ready-" + session.profileId);
            fd = Os.open(marker.getAbsolutePath(), OsConstants.O_WRONLY | OsConstants.O_CREAT
                    | OsConstants.O_EXCL | OsConstants.O_NOFOLLOW, 0600);
            byte[] data = (session.profileId + ":" + revision + "\n").getBytes(StandardCharsets.US_ASCII);
            if (Os.write(fd, data, 0, data.length) != data.length) throw new IllegalStateException();
            Os.fsync(fd);
            rendered.set(true);
        } catch (Exception | LinkageError error) { fallback(); }
        finally { if (fd != null) try { Os.close(fd); } catch (Exception ignored) { } }
    }

    private void probeGuard() {
        if (closed.get() || started.get() || !BetaBridgeGate.ready(bridge, webView)) return;
        webView.evaluateJavascript("(async()=>{try{if(!(window.Capacitor&&window.Capacitor.isNativePlatform&&"
                + "window.Capacitor.isNativePlatform()&&window.androidBridge&&typeof window.androidBridge.postMessage==='function'&&"
                + "window.sonderBetaProbe&&!window.CapacitorHttpAndroidInterface&&!window.CapacitorCookiesAndroidInterface))return;"
                + "const app=await window.Capacitor.nativePromise('App','getInfo',{});"
                + "if(!app||app.id!=='no.pecori.sonder.beta')return;let denied=false;"
                + "try{await Promise.race([window.Capacitor.nativePromise('CapacitorHttp','get',{url:'http://127.0.0.1:9/'}),"
                + "new Promise((_,reject)=>setTimeout(()=>reject({}),3000))]);}catch(e){denied=e&&e.code==='SONDER_LIVE_DENIED';}"
                + "if(!denied)return;if(" + session.fixtureProbeFailure + "){window.sonderBetaProbe.postMessage('fixture-failed');return;}"
                + "if('serviceWorker'in navigator&&(navigator.serviceWorker.controller||"
                + "(await navigator.serviceWorker.getRegistrations()).length))return;window.sonderBetaProbe.postMessage('ready');}catch(_){}})()", null);
    }

    private void startAfterProbe() {
        if (closed.get() || !(ORIGIN + PROBE).equals(webView.getUrl()) || !BetaBridgeGate.ready(bridge, webView)
                || !started.compareAndSet(false, true)) return;
    }

    private void poll() {
        try {
            HttpURLConnection connection = connect("/__sonder_beta__/revision");
            long next;
            try (InputStream input = connection.getInputStream()) {
                JSONObject json = new JSONObject(new String(readLimited(input, 1024), StandardCharsets.UTF_8));
                next = json.getLong("revision");
                if (next < 0) throw new IllegalStateException();
            } finally { connection.disconnect(); }
            if (!started.get()) return;
            if (!apiConfirmed) {
                HttpURLConnection api = connect("/api/auth/status");
                try (InputStream input = api.getInputStream()) {
                    JSONObject status = new JSONObject(new String(readLimited(input, 4096), StandardCharsets.UTF_8));
                    if (!status.optBoolean("required", false)) throw new IllegalStateException();
                    apiConfirmed = true;
                } finally { api.disconnect(); }
            }
            boolean first = false, changed = false;
            synchronized (this) {
                if (closed.get()) return;
                if (!live) { revision = next; generation.incrementAndGet(); live = true; first = true; }
                else if (next != revision) { revision = next; changed = true; }
            }
            if (first || changed) main.post(() -> { if (!closed.get() && live) webView.loadUrl(liveUrl(revision)); });
        } catch (Exception error) { fallback(); }
    }

    private HttpURLConnection connect(String resource) throws Exception {
        URL target = new URL("http://127.0.0.1:" + session.relayPort + resource);
        HttpURLConnection connection = (HttpURLConnection) target.openConnection(Proxy.NO_PROXY);
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(3000);
        connection.setReadTimeout(5000);
        connection.setRequestProperty("X-Sonder-Beta-Session", session.capability);
        if (connection.getResponseCode() != 200) { connection.disconnect(); throw new IllegalStateException(); }
        return connection;
    }

    private static byte[] readLimited(InputStream input, int limit) throws Exception {
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192]; int read;
        while ((read = input.read(buffer)) != -1) {
            if (output.size() + read > limit) throw new IllegalStateException();
            output.write(buffer, 0, read);
        }
        return output.toByteArray();
    }

    private static WebResourceResponse blocked() {
        return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", new HashMap<>(),
                new ByteArrayInputStream(new byte[0]));
    }

    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (!appOrigin(uri)) return blocked();
        String path = uri.getPath() == null ? "/" : uri.getPath();
        if (path.equals(PROBE) && request.isForMainFrame() && "GET".equals(request.getMethod()) && !live) {
            Map<String, String> headers = new HashMap<>(); headers.put("Content-Security-Policy", "default-src 'none'");
            return new WebResourceResponse("text/html", "utf-8", 200, "OK", headers,
                    new ByteArrayInputStream("<!doctype html><title>Preparing private live editing</title>".getBytes(StandardCharsets.UTF_8)));
        }
        if (!live || (!"GET".equals(request.getMethod()) && !"HEAD".equals(request.getMethod()))) return blocked();
        if (path.startsWith(Bridge.CAPACITOR_FILE_START)) {
            String local = path.substring(Bridge.CAPACITOR_FILE_START.length());
            if (documentRequest(request) || !BetaLivePathPolicy.insideSession(BetaApplication.liveFiles(), local)) return blocked();
            try {
                WebResourceResponse response = super.shouldInterceptRequest(view, request);
                return response == null ? blocked() : response;
            } catch (RuntimeException error) { return blocked(); }
        }
        if (path.equals(Bridge.CAPACITOR_HTTP_INTERCEPTOR_START)) {
            String resource = BetaLivePathPolicy.apiResource(uri.getQueryParameter(Bridge.CAPACITOR_HTTP_INTERCEPTOR_URL_PARAM));
            String id = uri.getQueryParameter("id");
            return resource == null || documentRequest(request) || (id != null && !id.matches("[a-f0-9]{32}"))
                    ? blocked() : proxy(request, resource, id);
        }
        if (path.equals("/api") || path.startsWith("/api/") || path.startsWith(Bridge.CAPACITOR_CONTENT_START)
                || path.startsWith(Bridge.CAPACITOR_HTTP_INTERCEPTOR_START)) return blocked();
        long current = generation.get();
        String resource = uri.getEncodedPath();
        if (resource == null || resource.isEmpty()) resource = "/";
        if (uri.getEncodedQuery() != null) resource += "?" + uri.getEncodedQuery();
        try {
            HttpURLConnection connection = connect(resource);
            String type = connection.getContentType();
            byte[] content;
            try (InputStream input = connection.getInputStream()) { content = readLimited(input, MAX_ASSET_BYTES); }
            finally { connection.disconnect(); }
            if (!live || current != generation.get()) return blocked();
            String mime = type == null ? "application/octet-stream" : type.split(";", 2)[0].trim();
            if (!mime.matches("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")) mime = "application/octet-stream";
            String encoding = mime.startsWith("text/") || mime.contains("javascript") || mime.contains("json") ? "utf-8" : null;
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-store"); headers.put("Content-Security-Policy", CONTENT_POLICY);
            return new WebResourceResponse(mime, encoding, 200, "OK", headers, new ByteArrayInputStream(content));
        } catch (Exception error) { fallback(); return blocked(); }
    }


    private static boolean documentRequest(WebResourceRequest request) {
        if (request.isForMainFrame()) return true;
        Map<String, String> headers = request.getRequestHeaders();
        if (headers == null) return false;
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (entry.getKey() == null) continue;
            String key = entry.getKey().toLowerCase(Locale.ROOT);
            String value = entry.getValue() == null ? "" : entry.getValue().toLowerCase(Locale.ROOT);
            if (key.equals("upgrade-insecure-requests") || key.equals("sec-fetch-mode") && value.equals("navigate")
                    || key.equals("sec-fetch-dest") && (value.equals("document") || value.equals("iframe"))) return true;
        }
        return false;
    }

    private WebResourceResponse proxy(WebResourceRequest request, String resource, String id) {
        HttpURLConnection connection = null;
        boolean registered = false;
        try {
            URL target = new URL("http://127.0.0.1:" + session.relayPort + resource);
            connection = (HttpURLConnection) target.openConnection(Proxy.NO_PROXY);
            if (id != null) {
                if (!guard.register(id, connection)) { connection.disconnect(); return blocked(); }
                registered = true;
            }
            connection.setInstanceFollowRedirects(false); connection.setUseCaches(false);
            connection.setConnectTimeout(3000); connection.setReadTimeout(10000);
            connection.setRequestMethod(request.getMethod());
            connection.setRequestProperty("X-Sonder-Beta-Session", session.capability);
            Map<String, String> requested = request.getRequestHeaders();
            if (requested != null) for (Map.Entry<String, String> entry : requested.entrySet()) {
                if (entry.getKey() == null) continue;
                String name = entry.getKey().toLowerCase(Locale.ROOT), value = entry.getValue();
                if (!name.equals("authorization") && !name.equals("x-sonder-device-id") && !name.equals("x-sonder-user-id")
                        && !name.equals("range") && !name.equals("accept") && !name.equals("x-sonder-download")
                        && !name.equals("if-range") && !name.equals("if-none-match")) continue;
                if (value == null || value.length() > 4096 || value.contains("\r") || value.contains("\n")) throw new IllegalArgumentException();
                connection.setRequestProperty(name, value);
            }
            if (registered && !guard.active(id, connection)) throw new IllegalStateException();
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300 && status < 400 || status > 599) throw new IllegalStateException();
            String contentType = connection.getContentType();
            String mime = contentType == null ? "application/octet-stream" : contentType.split(";", 2)[0].trim();
            if (!mime.matches("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")) mime = "application/octet-stream";
            Map<String, String> headers = new HashMap<>();
            for (String name : new String[] { "Content-Length", "Content-Range", "Accept-Ranges", "ETag",
                    "Last-Modified", "Retry-After", "X-Sonder-Media-Version" }) {
                String value = connection.getHeaderField(name); if (value != null) headers.put(name, value);
            }
            headers.put("Cache-Control", "no-store");
            final HttpURLConnection owned = connection;
            final boolean tracked = registered;
            InputStream input = request.getMethod().equals("HEAD") ? null :
                    status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (input == null) input = new ByteArrayInputStream(new byte[0]);
            InputStream stream = new FilterInputStream(input) {
                @Override public void close() throws java.io.IOException {
                    try { super.close(); } finally { if (tracked) guard.finish(id, owned); owned.disconnect(); }
                }
            };
            String reason = connection.getResponseMessage();
            if (reason == null || !reason.matches("[\\x20-\\x7e]{1,80}")) reason = status < 400 ? "OK" : "Error";
            connection = null;
            return new WebResourceResponse(mime, null, status, reason, headers, stream);
        } catch (Exception error) {
            if (connection != null) { if (registered) guard.finish(id, connection); connection.disconnect(); }
            return blocked();
        }
    }

    private void fallback() {
        if (closed.get()) return;
        close();
        main.post(() -> BetaLiveLauncherActivity.returnToBundle(bridge.getActivity()));
    }

    @Override public void close() {
        synchronized (this) {
            if (!closed.compareAndSet(false, true)) return;
            live = false; generation.incrementAndGet();
        }
        poller.shutdownNow();
        main.removeCallbacksAndMessages(null);
        guard.close();
        try { WebViewCompat.removeWebMessageListener(webView, "sonderBetaProbe"); }
        catch (RuntimeException | LinkageError ignored) { }
        try { WebViewCompat.removeWebMessageListener(webView, "sonderBetaReady"); }
        catch (RuntimeException | LinkageError ignored) { }
        if (shim != null) try { shim.remove(); } catch (RuntimeException | LinkageError ignored) { }
    }
}
