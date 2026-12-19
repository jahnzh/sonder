package no.pecori.sonder;

import java.util.Arrays;

/** Clock-independent timer and gain calculation, shared by the service and its unit tests. */
final class SleepTimerModel {
    static final class Step {
        final float gain;
        final boolean stop;
        final double seekTo;
        Step(float gain, boolean stop, double seekTo) {
            this.gain = gain;
            this.stop = stop;
            this.seekTo = seekTo;
        }
    }

    private String kind = "off";
    private long deadline;
    private boolean fade;
    private double fadeSeconds = 30;
    private double[] boundaries = new double[0];
    private double duration;
    private double tail;
    private boolean continues;
    private double target;
    private float gain = 1;
    private long lastTick = -1;

    void clock(long deadline, boolean fade, double fadeSeconds) {
        this.kind = "clock";
        this.deadline = deadline;
        this.fade = fade;
        this.fadeSeconds = Math.max(0.001, fadeSeconds);
    }

    void chapter(double[] boundaries, double duration, double tail, boolean continues,
                 double position, boolean fade, double fadeSeconds) {
        this.kind = "chapter";
        this.boundaries = Arrays.copyOf(boundaries, boundaries.length);
        Arrays.sort(this.boundaries);
        this.duration = duration;
        this.tail = Math.max(0, tail);
        this.continues = continues;
        this.fade = fade;
        this.fadeSeconds = Math.max(0.001, fadeSeconds);
        seek(position);
    }

    void seek(double position) {
        if (!kind.equals("chapter")) return;
        target = duration;
        for (double boundary : boundaries) {
            if (boundary > position && boundary < target) { target = boundary; break; }
        }
    }

    void clear() { kind = "off"; }
    void waitForTrack() { kind = "waiting"; }
    void reset() { kind = "off"; gain = 1; lastTick = -1; }
    boolean active() { return !kind.equals("waiting") && (!kind.equals("off") || gain < 0.9999f); }

    long delay(long wallTime, double position, double rate, boolean paused) {
        if (kind.equals("off")) return 100;
        if (kind.equals("chapter") && paused) return 10000;
        double remainingMs = kind.equals("clock") ? deadline - wallTime
            : (Math.max(0, target - position) + (target >= duration ? tail : 0)) / Math.max(0.01, rate) * 1000;
        double beforeFade = remainingMs - (fade ? fadeSeconds * 1000 : 0);
        if (gain < 0.9999f && beforeFade > 0) return 100;
        return (long) Math.max(100, beforeFade - 100);
    }

    Step step(long wallTime, long elapsedTime, double position, double rate, boolean paused, boolean ended) {
        long elapsed = lastTick < 0 ? 0 : Math.max(0, elapsedTime - lastTick);
        lastTick = elapsedTime;
        if (kind.equals("waiting")) return new Step(gain, false, -1);
        double remaining = Double.POSITIVE_INFINITY;
        boolean stop = false;
        double seekTo = -1;
        if (kind.equals("clock")) {
            remaining = (deadline - wallTime) / 1000.0;
            stop = remaining <= 0;
        } else if (kind.equals("chapter")) {
            boolean atFileEnd = target >= duration;
            remaining = (Math.max(0, target - position) + (atFileEnd ? tail : 0)) / Math.max(0.01, rate);
            stop = atFileEnd ? ended && !continues : position >= target;
            if (stop && !atFileEnd) seekTo = target;
        }
        if (stop) {
            kind = "off";
            gain = 1;
            return new Step(gain, true, seekTo);
        }
        float desired = fade && !kind.equals("off")
            ? (float) Math.max(0, Math.min(1, remaining / fadeSeconds)) : 1;
        float maxStep = elapsed / 500f;
        gain = paused ? desired : Math.max(gain - maxStep, Math.min(gain + maxStep, desired));
        return new Step(gain, false, -1);
    }
}
