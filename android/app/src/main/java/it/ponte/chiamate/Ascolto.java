package it.ponte.chiamate;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONObject;

import java.util.Calendar;

/**
 * "Ponte in ascolto": mentre l'SDR lavora, l'app chiede ogni pochi secondi se dal computer è arrivato un 📞.
 * Se sì, e Ponte non è già aperto davanti, mostra una notifica dell'app (nome, azienda, numero, tasto Chiama).
 * La chiamata parte SOLO quando l'SDR tocca Chiama: mai da sola.
 */
public class Ascolto extends Service {
    static final int NOTIF_FG = 7201, NOTIF_CALL = 7202;
    static volatile boolean davanti = false; // WebActivity visibile: la scheda in pagina basta
    volatile boolean run = false;
    Thread t;

    static void avvia(Context c) {
        try {
            if (Ponte.prefs(c).getString("token", null) == null) return;
            Intent i = new Intent(c, Ascolto.class);
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
        } catch (Throwable e) { Ponte.problem(c, "ascolto avvio", e); }
    }

    static void canali(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) c.getSystemService(NOTIFICATION_SERVICE);
        NotificationChannel q = new NotificationChannel("ascolto", "Ponte in ascolto", NotificationManager.IMPORTANCE_MIN);
        q.setShowBadge(false); nm.createNotificationChannel(q);
        NotificationChannel k = new NotificationChannel("dalpc", "Chiamate dal computer", NotificationManager.IMPORTANCE_HIGH);
        k.enableVibration(true); k.setVibrationPattern(new long[]{0, 200, 100, 200, 100, 200});
        k.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC); nm.createNotificationChannel(k);
    }

    static PendingIntent apri(Context c, int req, JSONObject call, boolean vai) {
        Intent i = new Intent(c, WebActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (call != null) { i.putExtra("pcCall", call.toString()); i.putExtra("pcVai", vai); }
        return PendingIntent.getActivity(c, req, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    @Override public void onCreate() {
        super.onCreate();
        canali(this);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, "ascolto") : new Notification.Builder(this);
        b.setSmallIcon(android.R.drawable.sym_action_call).setContentTitle("Ponte è pronto")
            .setContentText("Le chiamate mandate dal computer arrivano qui").setContentIntent(apri(this, 1, null, false)).setOngoing(true);
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(NOTIF_FG, b.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(NOTIF_FG, b.build());
        } catch (Throwable e) { Ponte.problem(this, "ascolto primo piano", e); stopSelf(); }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (!run) { run = true; t = new Thread(this::giro, "ponte-ascolto"); t.start(); }
        return START_STICKY;
    }

    static boolean orario() {
        Calendar c = Calendar.getInstance();
        int d = c.get(Calendar.DAY_OF_WEEK), h = c.get(Calendar.HOUR_OF_DAY);
        return d != Calendar.SATURDAY && d != Calendar.SUNDAY && h >= 8 && h < 20;
    }

    void giro() {
        long ultimo = Ponte.prefs(this).getLong("pcUltimo", 0);
        int errori = 0;
        while (run) {
            String tok = Ponte.prefs(this).getString("token", null);
            if (tok == null) { stopSelf(); return; }
            long pausa = 4000;
            if (!orario()) pausa = 60000;
            else try {
                JSONObject r = Ponte.post("/api/phone/app-last", new JSONObject(), tok);
                errori = 0;
                JSONObject k = r.optJSONObject("call");
                if (k != null && k.optLong("id") > ultimo) {
                    ultimo = k.optLong("id");
                    Ponte.prefs(this).edit().putLong("pcUltimo", ultimo).apply();
                    if (!davanti && (k.optBoolean("test") || System.currentTimeMillis() - ultimo < 60000)) notifica(k);
                }
            } catch (Ponte.PonteError e) { if (e.code == 401) { stopSelf(); return; } pausa = Math.min(60000, 4000L << Math.min(4, ++errori)); }
            catch (Throwable e) { pausa = Math.min(60000, 4000L << Math.min(4, ++errori)); }
            try { Thread.sleep(pausa); } catch (InterruptedException e) { return; }
        }
    }

    void notifica(JSONObject k) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            boolean test = k.optBoolean("test");
            String nome = k.optString("nome", ""), tel = k.optString("tel", ""), az = k.optString("az", "");
            String titolo = test ? "Prova riuscita 👍" : "📞 Chiama " + (nome.isEmpty() ? tel : nome);
            String testo = test ? "Le chiamate dal computer arriveranno così." : (az.isEmpty() ? "" : az + " · ") + tel;
            Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, "dalpc") : new Notification.Builder(this);
            b.setSmallIcon(android.R.drawable.sym_action_call).setContentTitle(titolo).setContentText(testo)
                .setStyle(new Notification.BigTextStyle().bigText(testo)).setAutoCancel(true)
                .setVisibility(Notification.VISIBILITY_PUBLIC).setCategory(Notification.CATEGORY_CALL)
                .setPriority(Notification.PRIORITY_HIGH).setContentIntent(apri(this, 2, k, false));
            if (Build.VERSION.SDK_INT >= 26) b.setTimeoutAfter(120000);
            if (!test) b.addAction(new Notification.Action.Builder(null, "📞 Chiama", apri(this, 3, k, true)).build());
            nm.notify(NOTIF_CALL, b.build());
        } catch (Throwable e) { Ponte.problem(this, "ascolto notifica", e); }
    }

    static void togliNotifica(Context c) { try { ((NotificationManager) c.getSystemService(NOTIFICATION_SERVICE)).cancel(NOTIF_CALL); } catch (Throwable ignored) {} }

    @Override public void onDestroy() { run = false; if (t != null) t.interrupt(); super.onDestroy(); }
    @Override public IBinder onBind(Intent i) { return null; }
}
