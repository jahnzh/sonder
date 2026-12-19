package no.pecori.sonder;

import android.net.Uri;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import java.io.File;
import java.io.IOException;
import java.util.List;
import java.util.Map;

/** Check every media request, including resources referenced by a playlist. */
@UnstableApi
final class BetaLiveDataSource implements DataSource {
    private final DataSource inner;
    private final File root;
    private final int port;

    BetaLiveDataSource(DataSource inner, File root, int port) { this.inner = inner; this.root = root; this.port = port; }
    @Override public void addTransferListener(@NonNull TransferListener listener) { inner.addTransferListener(listener); }
    @Override public long open(@NonNull DataSpec spec) throws IOException {
        if (!BetaLiveAudioAccess.mediaUri(root, spec.uri.toString(), port)) throw new IOException("Live media is restricted");
        return inner.open(spec);
    }
    @Override public int read(@NonNull byte[] buffer, int offset, int length) throws IOException { return inner.read(buffer, offset, length); }
    @Nullable @Override public Uri getUri() { return inner.getUri(); }
    @NonNull @Override public Map<String, List<String>> getResponseHeaders() { return inner.getResponseHeaders(); }
    @Override public void close() throws IOException { inner.close(); }
}
