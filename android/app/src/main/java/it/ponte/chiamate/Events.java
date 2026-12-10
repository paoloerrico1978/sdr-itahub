package it.ponte.chiamate;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.telephony.TelephonyManager;

/** Riavvio del telefono: rimette l'invio periodico. Fine di una chiamata: invia subito. */
public class Events extends BroadcastReceiver {
    @Override public void onReceive(Context c, Intent i) {
        try { handle(c, i); } catch (Throwable e) { Ponte.problem(c, "evento", e); }
    }

    void handle(Context c, Intent i) {
        String a = i.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(a) || Intent.ACTION_MY_PACKAGE_REPLACED.equals(a)) { if (Ponte.prefs(c).getString("token", null) != null) { Ponte.schedule(c); Ascolto.avvia(c); } return; }
        if (TelephonyManager.ACTION_PHONE_STATE_CHANGED.equals(a) && TelephonyManager.EXTRA_STATE_IDLE.equals(i.getStringExtra(TelephonyManager.EXTRA_STATE))) Ponte.syncSoon(c);
    }
}
