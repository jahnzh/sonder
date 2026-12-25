package no.pecori.sonder;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.Nullable;
import com.getcapacitor.JSObject;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Durable, account-scoped sleep stop; compare before deleting so a newer stop is never lost. */
final class NativeSleepCheckpoint {
    /** More than one is left only when page after page opened a book without taking the place. */
    private static final int MOST_LEFT = 5;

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

    /**
     * A page opens a book and did not take the place kept (the answer reached it too late): the place is put aside, so
     * that the next one kept does not replace it. It stays until a page says it has taken it.
     */
    static synchronized void putAside(Context context) {
        JSObject current = read(context);
        if (current == null) return;
        JSONArray before = left(context), after = new JSONArray();
        for (int i = Math.max(0, before.length() + 1 - MOST_LEFT); i < before.length(); i++) after.put(before.opt(i));
        after.put(current);
        preferences(context).edit().putString("left", after.toString()).remove("checkpoint").commit();
    }

    /** The places put aside, oldest first. */
    static synchronized JSONArray left(Context context) {
        String text = preferences(context).getString("left", null);
        if (text == null) return new JSONArray();
        try { return new JSONArray(text); } catch (JSONException ignored) { return new JSONArray(); }
    }

    private static boolean is(@Nullable JSONObject kept, String recordingId, String trackId, int userId, String origin, double updatedAt) {
        return kept != null && recordingId.equals(kept.optString("recordingId")) &&
            trackId.equals(kept.optString("trackId")) && userId == kept.optInt("userId", -1) &&
            origin.equals(kept.optString("serverOrigin")) && updatedAt == kept.optDouble("updatedAt", -1);
    }

    static synchronized void clear(Context context, String recordingId, String trackId, int userId, String origin, double updatedAt) {
        if (is(read(context), recordingId, trackId, userId, origin, updatedAt))
            preferences(context).edit().remove("checkpoint").apply();
        JSONArray before = left(context), after = new JSONArray();
        for (int i = 0; i < before.length(); i++)
            if (!is(before.optJSONObject(i), recordingId, trackId, userId, origin, updatedAt)) after.put(before.opt(i));
        if (after.length() == before.length()) return;
        if (after.length() == 0) preferences(context).edit().remove("left").apply();
        else preferences(context).edit().putString("left", after.toString()).apply();
    }
}
