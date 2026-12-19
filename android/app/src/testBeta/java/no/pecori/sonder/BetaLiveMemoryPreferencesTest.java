package no.pecori.sonder;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

import android.content.SharedPreferences;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import org.junit.Test;

public class BetaLiveMemoryPreferencesTest {
    @Test public void webViewVersionAndServerPathStayInTheLiveProcess() {
        SharedPreferences live = BetaLiveMemoryPreferences.named("CapWebViewSettings");
        live.edit().clear().commit();
        assertNull(live.getString("lastBinaryVersionCode", null));
        assertNull(live.getString("lastBinaryVersionName", null));
        assertNull(live.getString("serverBasePath", null));
        live.edit().putString("lastBinaryVersionCode", "fixture-version")
            .putString("lastBinaryVersionName", "fixture-name").putString("serverBasePath", "fixture-live-path").apply();
        SharedPreferences recreated = BetaLiveMemoryPreferences.named("CapWebViewSettings");
        assertSame(live, recreated);
        assertEquals("fixture-version", recreated.getString("lastBinaryVersionCode", null));
        assertEquals("fixture-name", recreated.getString("lastBinaryVersionName", null));
        assertEquals("fixture-live-path", recreated.getString("serverBasePath", null));
        assertNull(BetaLiveMemoryPreferences.named("CapacitorStorage").getString("serverBasePath", null));
        recreated.edit().putString("lastBinaryVersionCode", "new-fixture-version")
            .putString("serverBasePath", "").apply();
        assertEquals("", live.getString("serverBasePath", null));
    }

    @Test public void copiesCollectionsAndAppliesRemovalsWithoutLeakingBetweenNames() {
        SharedPreferences prefs = BetaLiveMemoryPreferences.named("fixture-one");
        SharedPreferences other = BetaLiveMemoryPreferences.named("fixture-two");
        prefs.edit().clear().commit(); other.edit().clear().commit();
        Set<String> source = new HashSet<>(Arrays.asList("one", "two"));
        prefs.edit().putStringSet("values", source).putBoolean("enabled", true).putInt("count", 4).commit();
        source.add("outside");
        Set<String> read = prefs.getStringSet("values", null);
        read.add("another");
        assertEquals(2, prefs.getStringSet("values", null).size());
        assertTrue(prefs.getBoolean("enabled", false));
        assertEquals(4, prefs.getInt("count", 0));
        assertFalse(other.contains("values"));
        prefs.edit().remove("enabled").putString("empty", null).apply();
        assertFalse(prefs.contains("enabled"));
        assertFalse(prefs.contains("empty"));
        prefs.edit().clear().commit();
        assertTrue(prefs.getAll().isEmpty());
    }
}
