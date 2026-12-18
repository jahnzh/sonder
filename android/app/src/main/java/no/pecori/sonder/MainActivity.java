package no.pecori.sonder;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(SonderAudioPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
