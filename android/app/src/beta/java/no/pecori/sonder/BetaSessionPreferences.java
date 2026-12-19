package no.pecori.sonder;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONObject;

/** Disposable preferences: no calls reach the bundled beta's shared preferences. */
@CapacitorPlugin(name = "Preferences")
public final class BetaSessionPreferences extends Plugin {
    // The process is dedicated to one session, so recreation retains its data
    // without ever opening the bundled process's shared preferences.
    private static final Map<String, String> values = new ConcurrentHashMap<>();

    private String key(PluginCall call) {
        String key = call.getString("key");
        return key != null && !key.isEmpty() && key.length() <= 256 ? key : null;
    }

    @PluginMethod public void get(PluginCall call) {
        String key = key(call); if (key == null) { call.reject("Invalid key"); return; }
        JSObject result = new JSObject(); result.put("value", values.containsKey(key) ? values.get(key) : JSONObject.NULL); call.resolve(result);
    }
    @PluginMethod public void set(PluginCall call) {
        String key = key(call), value = call.getString("value");
        if (key == null || value == null || value.length() > 131072) { call.reject("Invalid preference"); return; }
        values.put(key, value); call.resolve();
    }
    @PluginMethod public void remove(PluginCall call) {
        String key = key(call); if (key == null) { call.reject("Invalid key"); return; }
        values.remove(key); call.resolve();
    }
    @PluginMethod public void keys(PluginCall call) {
        JSArray keys = new JSArray(); for (String key : values.keySet()) keys.put(key);
        JSObject result = new JSObject(); result.put("keys", keys); call.resolve(result);
    }
    @PluginMethod public void clear(PluginCall call) { values.clear(); call.resolve(); }
}
