package no.pecori.sonder;

import static org.junit.Assert.*;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Point;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.webkit.WebView;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.filters.SdkSuppress;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry;
import androidx.test.runner.lifecycle.Stage;
import com.getcapacitor.BridgeActivity;
import java.io.InputStream;
import java.util.concurrent.Callable;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Exercises the real Android keyboard in an isolated emulator. */
@RunWith(AndroidJUnit4.class)
@SdkSuppress(minSdkVersion = 35)
public class KeyboardVisibilityTest {
    private static <T> T main(Callable<T> action) throws Exception {
        FutureTask<T> task = new FutureTask<>(action);
        InstrumentationRegistry.getInstrumentation().runOnMainSync(task);
        return task.get(5, TimeUnit.SECONDS);
    }

    private interface Condition { boolean check() throws Exception; }

    private static void eventually(String message, long timeoutMs, Condition condition) throws Exception {
        long end = SystemClock.elapsedRealtime() + timeoutMs;
        while (SystemClock.elapsedRealtime() < end) {
            if (condition.check()) return;
            SystemClock.sleep(100);
        }
        assertTrue(message, condition.check());
    }

    private static String evaluate(WebView web, String script) throws Exception {
        CountDownLatch done = new CountDownLatch(1);
        AtomicReference<String> value = new AtomicReference<>();
        main(() -> { web.evaluateJavascript(script, result -> { value.set(result); done.countDown(); }); return null; });
        assertTrue("JavaScript evaluation completed", done.await(5, TimeUnit.SECONDS));
        return value.get();
    }

    private static void shell(String command) throws Exception {
        ParcelFileDescriptor fd = InstrumentationRegistry.getInstrumentation().getUiAutomation().executeShellCommand(command);
        try (InputStream output = new ParcelFileDescriptor.AutoCloseInputStream(fd)) { while (output.read() != -1) {} }
    }

    private static boolean keyboardVisible(WebView web) throws Exception {
        return main(() -> {
            WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(web);
            return insets != null && insets.isVisible(WindowInsetsCompat.Type.ime());
        });
    }

    private static boolean passwordAboveKeyboard(BridgeActivity activity, WebView web) throws Exception {
        JSONObject bounds = new JSONObject(evaluate(web, "(()=>{const r=document.querySelector('#signin-password').getBoundingClientRect();"
            + "return {bottom:r.bottom,offset:visualViewport.offsetTop,scale:devicePixelRatio};})()"));
        int[] location = new int[2];
        Point screen = new Point();
        int keyboard = main(() -> {
            web.getLocationOnScreen(location);
            activity.getWindowManager().getDefaultDisplay().getRealSize(screen);
            return ViewCompat.getRootWindowInsets(web).getInsets(WindowInsetsCompat.Type.ime()).bottom;
        });
        double fieldBottom = location[1] + (bounds.getDouble("bottom") - bounds.getDouble("offset")) * bounds.getDouble("scale");
        return fieldBottom <= screen.y - keyboard + 1;
    }

    @Test public void tappingPasswordKeepsItAboveTheKeyboardAndRestoresThePage() throws Exception {
        Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
        context.startActivity(new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        AtomicReference<Activity> current = new AtomicReference<>();
        eventually("the app opens", 10000, () -> main(() -> {
            for (Activity activity : ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)) {
                if (activity instanceof MainActivity) { current.set(activity); return true; }
            }
            return false;
        }));
        BridgeActivity activity = (BridgeActivity) current.get();
        WebView web = main(() -> activity.getBridge().getWebView());
        eventually("the sign-in page loads", 20000, () -> "true".equals(evaluate(web,
            "!!document.querySelector('#signin-password')")));
        int originalHeight = main(web::getHeight);
        JSONObject input = new JSONObject(evaluate(web, "(()=>{const r=document.querySelector('#signin-password').getBoundingClientRect();"
            + "return {x:r.x+r.width/2,y:r.y+r.height/2,scale:devicePixelRatio};})()"));
        int[] location = new int[2];
        main(() -> { web.getLocationOnScreen(location); return null; });
        int x = location[0] + (int) Math.round(input.getDouble("x") * input.getDouble("scale"));
        int y = location[1] + (int) Math.round(input.getDouble("y") * input.getDouble("scale"));
        shell("input tap " + x + " " + y);
        eventually("the actual keyboard opens", 10000, () -> keyboardVisible(web));
        eventually("the password is above the actual keyboard", 10000, () -> passwordAboveKeyboard(activity, web));
        eventually("the WebView shrinks above the keyboard", 10000, () -> main(web::getHeight) < originalHeight - 100);
        eventually("the focused password is in the visible viewport", 10000, () -> "true".equals(evaluate(web,
            "(()=>{const e=document.querySelector('#signin-password'),r=e.getBoundingClientRect(),v=visualViewport;"
            + "return document.activeElement===e&&r.top>=v.offsetTop&&r.bottom<=v.offsetTop+v.height;})()")));
        shell("input keyevent KEYCODE_BACK");
        eventually("the keyboard closes", 10000, () -> !keyboardVisible(web));
        eventually("the WebView restores its height", 10000, () -> main(web::getHeight) >= originalHeight - 1);
        main(() -> { activity.finish(); return null; });
    }
}
