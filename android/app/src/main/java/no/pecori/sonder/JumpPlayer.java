package no.pecori.sonder;

import androidx.annotation.NonNull;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.Player;
import androidx.media3.common.util.UnstableApi;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;

/**
 * The player as headphones, the lock screen and Bluetooth see it. It holds one file of the book, so Media3's own
 * "previous" goes to the start of that file and its "next" has nowhere to go. Here next and previous, forward and
 * rewind all jump as the app's own buttons do.
 */
@UnstableApi
abstract class JumpPlayer extends ForwardingPlayer {
    /** The jump of the app's buttons (`skip` in src/player.tsx). */
    static final long JUMP_MS = 30_000L;
    /** After a jump past an edge the app loads another file and finds its place there; until then it makes every jump. */
    private static final long HANDOVER_MS = 5_000L;

    // By equality: Media3 removes a listener by a new object equal to the one it added.
    private final Map<Player.Listener, Player.Listener> listeners = new HashMap<>();
    private long appJumpsUntilMs = Long.MIN_VALUE;

    JumpPlayer(@NonNull Player player) { super(player); }

    /** Moves within the file; `fromMs` is the place left. */
    abstract void jumpWithinFile(long targetMs, long fromMs);

    /** Lets the app make a jump that leaves the file, as only it knows the other files; false when it cannot. */
    abstract boolean jumpInApp(long deltaMs);

    abstract long nowMs();

    private void jump(long deltaMs) {
        if (getCurrentMediaItem() == null) return;
        long from = Math.max(0, getCurrentPosition());
        long duration = getDuration();
        long target = from + deltaMs;
        boolean leaves = target < 0 || (duration != C.TIME_UNSET && target >= duration);
        // Quick presses across an edge add up in the app, which knows the place it is loading.
        if ((leaves || nowMs() < appJumpsUntilMs) && jumpInApp(deltaMs)) {
            appJumpsUntilMs = nowMs() + HANDOVER_MS;
            return;
        }
        target = Math.max(0, target);
        jumpWithinFile(duration != C.TIME_UNSET ? Math.min(target, duration) : target, from);
    }

    @Override public final void seekBack() { jump(-JUMP_MS); }
    @Override public final void seekToPrevious() { jump(-JUMP_MS); }
    @Override public final void seekToPreviousMediaItem() { jump(-JUMP_MS); }
    @Override public final void seekForward() { jump(JUMP_MS); }
    @Override public final void seekToNext() { jump(JUMP_MS); }
    @Override public final void seekToNextMediaItem() { jump(JUMP_MS); }

    /** A key whose command is not available never arrives: a single file has no next. */
    private Player.Commands withJumps(@NonNull Player.Commands commands) {
        if (getCurrentMediaItem() == null) return commands;
        return commands.buildUpon().addAll(COMMAND_SEEK_BACK, COMMAND_SEEK_FORWARD, COMMAND_SEEK_TO_PREVIOUS, COMMAND_SEEK_TO_NEXT).build();
    }

    @NonNull @Override public Player.Commands getAvailableCommands() { return withJumps(super.getAvailableCommands()); }
    @Override public boolean isCommandAvailable(int command) { return getAvailableCommands().contains(command); }

    /** The media card and Bluetooth learn the commands from the listener, not from the getter. */
    @Override public void addListener(@NonNull Player.Listener listener) {
        Player.Listener wrapped = (Player.Listener) Proxy.newProxyInstance(Player.Listener.class.getClassLoader(),
            new Class<?>[]{Player.Listener.class}, (proxy, method, args) -> {
                if (method.getDeclaringClass() == Object.class) {
                    if (method.getName().equals("equals")) return proxy == args[0];
                    if (method.getName().equals("hashCode")) return System.identityHashCode(proxy);
                    return method.invoke(listener, args);
                }
                if (method.getName().equals("onAvailableCommandsChanged")) args = new Object[]{withJumps((Player.Commands) args[0])};
                try {
                    return method.invoke(listener, args);
                } catch (InvocationTargetException error) {
                    throw error.getCause();
                }
            });
        if (listeners.putIfAbsent(listener, wrapped) == null) super.addListener(wrapped);
    }

    @Override public void removeListener(@NonNull Player.Listener listener) {
        Player.Listener wrapped = listeners.remove(listener);
        super.removeListener(wrapped != null ? wrapped : listener);
    }
}
