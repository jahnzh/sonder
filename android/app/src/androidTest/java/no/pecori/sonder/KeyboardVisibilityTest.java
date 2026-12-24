package no.pecori.sonder;

import static org.junit.Assert.*;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Point;
import android.hardware.display.DisplayManager;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.view.Display;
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

/** The sign-in page and the real keyboard below Android 15, on a disposable emulator without a connection. */
@RunWith(AndroidJUnit4.class)
@SdkSuppress(maxSdkVersion = 34)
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
        // A screen 320 wide, as at the largest display size: on a taller one the field is clear of the keyboard anyway.
        Point real = new Point();
        context.getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY).getRealSize(real);
        int density = Math.min(real.x, real.y) / 2;
        shell("wm density " + density);
        try {
            eventually("the screen is 320 wide", 5000, () -> context.getResources().getConfiguration().densityDpi == density);
            passwordStaysAboveTheKeyboard(context);
        } finally {
            shell("wm density reset");
        }
    }

    private static void passwordStaysAboveTheKeyboard(Context context) throws Exception {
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
        // Without a connection the app first says so, with the way to Sign in beside Retry.
        eventually("the sign-in page loads", 30000, () -> "true".equals(evaluate(web, "(()=>{"
            + "if(document.querySelector('#signin-password'))return true;"
            + "[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='Change server address')?.click();return false;})()")));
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
        shell("input keyevent KEYCODE_BACK");
        eventually("the keyboard closes", 10000, () -> !keyboardVisible(web));
        eventually("the WebView restores its height", 10000, () -> main(web::getHeight) >= originalHeight - 1);
        main(() -> { activity.finish(); return null; });
    }
}
