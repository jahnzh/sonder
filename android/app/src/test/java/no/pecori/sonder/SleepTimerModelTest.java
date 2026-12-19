package no.pecori.sonder;

import static org.junit.Assert.*;
import org.junit.Test;

public class SleepTimerModelTest {
    private SleepTimerModel.Step step(SleepTimerModel model, long time, double position, double rate, boolean paused, boolean ended) {
        return model.step(time, time, position, rate, paused, ended);
    }

    @Test public void clockFadeStopsOnTimeAndRestoresGainForNextPlayback() {
        SleepTimerModel model = new SleepTimerModel();
        model.clock(30000, true, 30);
        assertEquals(1, step(model, 0, 0, 1, false, false).gain, 0.001);
        assertEquals(.5, step(model, 15000, 15, 1, false, false).gain, 0.001);
        SleepTimerModel.Step end = step(model, 30000, 30, 1, false, false);
        assertTrue(end.stop);
        assertEquals(1, end.gain, 0.001);
        assertFalse(step(model, 30100, 30, 1, false, false).stop);
    }

    @Test public void longTimersDoNotWakeTheServiceTenTimesPerSecondUntilTheFade() {
        SleepTimerModel model = new SleepTimerModel();
        model.clock(100000, true, 30);
        assertEquals(69900, model.delay(0, 0, 1, false));
        assertEquals(100, model.delay(70000, 0, 1, false));
        model.clock(100000, false, 30);
        assertEquals(99900, model.delay(0, 0, 1, false));
    }

    @Test public void shortTimersPauseResumeCancelAndExtendWithoutAJump() {
        SleepTimerModel model = new SleepTimerModel();
        model.clock(10000, true, 10);
        assertEquals(1, step(model, 0, 0, 1, false, false).gain, 0.001);
        assertEquals(.5, step(model, 5000, 5, 1, false, false).gain, 0.001);
        model.clock(20000, true, 10);
        assertEquals(.7, step(model, 5100, 5, 1, false, false).gain, 0.001);
        assertEquals("gain recovery continues promptly after an extension", 100, model.delay(5100, 5, 1, false));
        model.clear();
        assertEquals(.9, step(model, 5200, 5, 1, false, false).gain, 0.001);
        assertEquals(1, step(model, 5300, 5, 1, false, false).gain, 0.001);
        model.clock(7000, true, 2);
        assertFalse(step(model, 6900, 5, 1, true, false).stop);
        assertTrue(step(model, 7000, 5, 1, true, false).stop);
    }

    @Test public void chapterSeeksRetargetAndContinuationsCarryTheFadeAcrossFiles() {
        SleepTimerModel model = new SleepTimerModel();
        model.chapter(new double[] {30, 60}, 100, 20, true, 10, true, 30);
        step(model, 0, 20, 1, false, false);
        assertEquals(1.0 / 3, step(model, 1000, 20, 1, false, false).gain, 0.001);
        model.seek(80);
        assertEquals(1, step(model, 2000, 80, 1, false, false).gain, 0.001);
        assertFalse(step(model, 3000, 100, 1, false, true).stop);
        model.chapter(new double[] {20}, 50, 0, false, 0, true, 30);
        assertEquals(1.0 / 3, step(model, 4000, 10, 1, false, false).gain, 0.001);
        SleepTimerModel.Step end = step(model, 5000, 20.2, 1, false, false);
        assertTrue(end.stop);
        assertEquals(20, end.seekTo, 0.001);
    }

    @Test public void seekingImmediatelyBeforeExpiryKeepsTheNewPosition() {
        SleepTimerModel model = new SleepTimerModel();
        model.clock(1000, true, 1);
        step(model, 0, 3, 1, false, false);
        model.seek(83);
        SleepTimerModel.Step end = step(model, 1000, 83, 1, false, false);
        assertTrue(end.stop);
        assertEquals(-1, end.seekTo, 0.001);
    }

    @Test public void transitionWaitsForTheConfiguredFileWithoutRestoringTheFade() {
        SleepTimerModel model = new SleepTimerModel();
        model.clock(10000, true, 10);
        step(model, 0, 0, 1, false, false);
        assertEquals(.5, step(model, 5000, 5, 1, false, false).gain, .001);
        model.waitForTrack();
        assertFalse(model.active());
        assertEquals(.5, step(model, 5100, 99, 1, true, true).gain, .001);
        model.chapter(new double[] {20}, 60, 0, false, 0, true, 30);
        assertFalse(step(model, 5200, 0, 1, false, false).stop);
    }
}
