package it.ponte.chiamate;

import android.app.Application;
import android.content.Context;
import android.os.Build;

import org.json.JSONObject;

import java.io.PrintWriter;
import java.io.StringWriter;

/** Se l'app si chiude per un errore, il dettaglio va a Ponte (così si può correggere). */
public class App extends Application {
    @Override public void onCreate() {
        super.onCreate();
        final Thread.UncaughtExceptionHandler prev = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((t, e) -> {
            try {
                StringWriter sw = new StringWriter(); e.printStackTrace(new PrintWriter(sw));
                String st = sw.toString(); if (st.length() > 6000) st = st.substring(0, 6000);
                Ponte.prefs(this).edit().putString("crash", st).commit();
                final String fs = st;
                Thread s = new Thread(() -> report(this, fs, "crash")); s.start(); s.join(4000);
            } catch (Throwable ignored) {}
            if (prev != null) prev.uncaughtException(t, e);
        });
        // errore rimasto da un avvio precedente
        final String old = Ponte.prefs(this).getString("crash", null);
        if (old != null) new Thread(() -> { if (report(this, old, "crash precedente")) Ponte.prefs(this).edit().remove("crash").apply(); }).start();
    }

    static String versione(Context c) {
        try { return c.getPackageManager().getPackageInfo(c.getPackageName(), 0).versionName; } catch (Throwable e) { return "?"; }
    }

    static boolean report(Context c, String stack, String tipo) {
        try {
            JSONObject b = new JSONObject();
            b.put("tipo", tipo); b.put("stack", stack); b.put("ver", versione(c));
            b.put("model", Build.MANUFACTURER + " " + Build.MODEL); b.put("android", Build.VERSION.RELEASE + " (SDK " + Build.VERSION.SDK_INT + ")");
            Ponte.post("/api/calllog/crash", b, Ponte.prefs(c).getString("token", null));
            return true;
        } catch (Throwable e) { return false; }
    }

    static String stack(Throwable e) { StringWriter sw = new StringWriter(); e.printStackTrace(new PrintWriter(sw)); String s = sw.toString(); return s.length() > 6000 ? s.substring(0, 6000) : s; }
}
