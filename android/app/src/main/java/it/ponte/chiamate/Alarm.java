package it.ponte.chiamate;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Sveglia oraria (9-18, lun-ven): invia a Ponte e rimette la prossima. */
public class Alarm extends BroadcastReceiver {
    @Override public void onReceive(Context c, Intent i) {
        final PendingResult pr = goAsync();
        final Context app = c.getApplicationContext();
        new Thread(() -> { try { Ponte.sync(app, "automatico"); } finally { Ponte.scheduleAlarm(app); pr.finish(); } }).start();
    }
}
