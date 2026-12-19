package no.pecori.sonder;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.Nullable;
import com.getcapacitor.JSObject;
import org.json.JSONException;

/** Durable, account-scoped sleep stop; compare before deleting so a newer stop is never lost. */
final class NativeSleepCheckpoint {
    private static SharedPreferences preferences(Context context) {
        return context.getSharedPreferences("sonder-native-sleep", Context.MODE_PRIVATE);
    }

    static synchronized void save(Context context, JSObject checkpoint) {
        preferences(context).edit().putString("checkpoint", checkpoint.toString()).commit();
    }

    @Nullable static synchronized JSObject read(Context context) {
        String text = preferences(context).getString("checkpoint", null);
        if (text == null) return null;
        try { return new JSObject(text); } catch (JSONException ignored) { return null; }
    }

    static synchronized void clear(Context context, String recordingId, String trackId, int userId, String origin, double updatedAt) {
        JSObject current = read(context);
        if (current != null && recordingId.equals(current.optString("recordingId")) &&
            trackId.equals(current.optString("trackId")) && userId == current.optInt("userId", -1) &&
            origin.equals(current.optString("serverOrigin")) && updatedAt == current.optDouble("updatedAt", -1)) {
            preferences(context).edit().remove("checkpoint").apply();
        }
    }
}
