package no.pecori.sonder;

/** Only a private file in the same app files directory can back a live session link. */
public final class BetaLiveSessionFile {
    private BetaLiveSessionFile() { }
    public static boolean validTarget(String target) {
        return target != null && target.matches("\\.sonder-beta-live-[a-f0-9]{16}");
    }
}
