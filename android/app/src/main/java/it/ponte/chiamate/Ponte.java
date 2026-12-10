package it.ponte.chiamate;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.os.Build;
import android.provider.CallLog;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.Locale;

/** Logica comune: abbinamento, lettura del registro chiamate, invio a Ponte. */
final class Ponte {
    static final String BASE = "https://sdr-itahub-production.up.railway.app";
    static final int JOB_PERIODIC = 1, JOB_NOW = 2;

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("ponte", Context.MODE_PRIVATE); }

    static JSONObject post(String path, JSONObject body, String token) throws Exception { return post(path, body, token, null); }

    static JSONObject post(String path, JSONObject body, String token, String cookie) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL(BASE + path).openConnection();
        h.setConnectTimeout(15000); h.setReadTimeout(30000);
        h.setRequestMethod("POST"); h.setDoOutput(true);
        h.setRequestProperty("Content-Type", "application/json");
        if (token != null) h.setRequestProperty("Authorization", "Bearer " + token);
        if (cookie != null) h.setRequestProperty("Cookie", cookie);
        try (OutputStream o = h.getOutputStream()) { o.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
        int code = h.getResponseCode();
        InputStream in = code < 400 ? h.getInputStream() : h.getErrorStream();
        ByteArrayOutputStream buf = new ByteArrayOutputStream();
        if (in != null) { byte[] b = new byte[4096]; int n; while ((n = in.read(b)) > 0) buf.write(b, 0, n); in.close(); }
        String txt = buf.toString("UTF-8");
        JSONObject j = txt.isEmpty() ? new JSONObject() : new JSONObject(txt);
        if (code >= 400) {
            if (code == 401 && token != null) j.put("unpaired", true);
            throw new PonteError(j.optString("error", "Errore " + code), code);
        }
        return j;
    }

    static final class PonteError extends Exception { final int code; PonteError(String m, int c) { super(m); code = c; } }

    static void pair(Context c, String user, String pass) throws Exception {
        JSONObject b = new JSONObject();
        b.put("username", user); b.put("password", pass); b.put("label", Build.MANUFACTURER + " " + Build.MODEL);
        JSONObject r = post("/api/calllog/pair", b, null);
        prefs(c).edit().putString("token", r.getString("token")).putString("name", r.optString("name", user))
                .putLong("since", System.currentTimeMillis() - 7L * 86400000L).commit();
        schedule(c);
        Ascolto.avvia(c);
    }

    /** Abbinamento con la sessione già aperta nell'app (cookie di Ponte). */
    static void pairSession(Context c, String cookie) throws Exception {
        JSONObject b = new JSONObject(); b.put("label", Build.MANUFACTURER + " " + Build.MODEL); b.put("ver", App.versione(c)); b.put("android", Build.VERSION.RELEASE);
        JSONObject r = post("/api/calllog/pair-session", b, null, cookie);
        prefs(c).edit().putString("token", r.getString("token")).putString("name", r.optString("name", ""))
                .putLong("since", System.currentTimeMillis() - 7L * 86400000L).commit();
        schedule(c);
    }

    static boolean canRead(Context c) { return c.checkSelfPermission(android.Manifest.permission.READ_CALL_LOG) == PackageManager.PERMISSION_GRANTED; }

    /** Manda le chiamate dall'ultimo invio (con un giorno di margine: Ponte scarta i doppioni); la prima volta tutto lo storico. Ritorna un messaggio di stato. */
    static String sync(Context c) { return sync(c, "manuale"); }

    static synchronized String sync(Context c, String how) {
        try { return syncInner(c, how); } catch (Throwable e) { problem(c, "invio", e); return save(c, "Errore: " + e); }
    }

    static String syncInner(Context c, String how) {
        SharedPreferences p = prefs(c);
        String token = p.getString("token", null);
        if (token == null) return "Non collegato";
        if (!canRead(c)) {
            // lo diciamo a Ponte, così l'admin vede che manca il permesso (su Xiaomi spesso serve "Consenti impostazioni con restrizioni")
            try { JSONObject b = new JSONObject(); b.put("perm", false); b.put("ver", App.versione(c)); b.put("android", Build.VERSION.RELEASE); post("/api/calllog/stato", b, token); } catch (Exception e) { }
            return save(c, "Manca il permesso al registro chiamate");
        }
        long since = p.getLong("since", System.currentTimeMillis() - 7L * 86400000L);
        // la prima volta con questa versione si manda tutto lo storico che c'è sul telefono (backup su Ponte)
        boolean storico = !p.getBoolean("storicoInviato", false);
        long from = storico ? 0L : since - 86400000L, maxTs = since;
        int lette = 0, nuove = 0;
        String[] cols = {CallLog.Calls.NUMBER, CallLog.Calls.DATE, CallLog.Calls.DURATION, CallLog.Calls.TYPE};
        for (int giro = 0; giro < 60; giro++) {
            JSONArray calls = new JSONArray(); long last = from;
            try (Cursor cur = c.getContentResolver().query(CallLog.Calls.CONTENT_URI, cols, CallLog.Calls.DATE + ">?",
                    new String[]{String.valueOf(from)}, CallLog.Calls.DATE + " ASC")) {
                if (cur != null) while (cur.moveToNext() && calls.length() < 500) {
                    JSONObject x = new JSONObject();
                    x.put("n", cur.getString(0)); long t = cur.getLong(1); x.put("t", t); x.put("d", cur.getLong(2)); x.put("ty", cur.getInt(3));
                    calls.put(x); if (t > maxTs) maxTs = t; if (t > last) last = t;
                }
            } catch (Exception e) { return save(c, "Errore lettura registro: " + e.getMessage()); }
            try {
                JSONObject b = new JSONObject(); b.put("calls", calls); b.put("ver", App.versione(c)); b.put("android", Build.VERSION.RELEASE);
                JSONObject r = post("/api/calllog/upload", b, token);
                p.edit().putLong("since", maxTs).apply();
                lette += calls.length(); nuove += r.optInt("matched");
            } catch (PonteError e) {
                if (e.code == 401) { p.edit().remove("token").apply(); return save(c, "Collegamento scaduto: rientra con email e password"); }
                return save(c, "Errore: " + e.getMessage());
            } catch (Exception e) { return save(c, "Invio non riuscito, riprovo più tardi (" + e + ")"); }
            // pieno: c'è dell'altro, si continua dall'ultima chiamata letta (Ponte scarta i doppioni)
            if (calls.length() < 500 || last <= from) break;
            from = last - 1;
        }
        if (storico) p.edit().putBoolean("storicoInviato", true).apply();
        return save(c, "Invio " + how + " riuscito: " + nuove + " nuove chiamate ai contatti (" + lette + " lette" + (storico ? ", storico completo salvato su Ponte" : "") + ")");
    }

    static String save(Context c, String msg) {
        String when = new SimpleDateFormat("dd/MM HH:mm", Locale.ITALY).format(new Date());
        prefs(c).edit().putString("last", when + " · " + msg).apply();
        return msg;
    }

    /** Mette gli invii automatici. Un errore qui non deve mai chiudere l'app: lo si segnala a Ponte e si va avanti. */
    static void schedule(Context c) {
        try {
            JobScheduler js = c.getSystemService(JobScheduler.class);
            ComponentName cn = new ComponentName(c, SyncJob.class);
            js.schedule(new JobInfo.Builder(JOB_PERIODIC, cn).setPeriodic(15 * 60 * 1000L)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true).build());
        } catch (Throwable e) { problem(c, "job", e); }
        try { scheduleAlarm(c); } catch (Throwable e) { problem(c, "sveglia", e); }
    }

    static void problem(Context c, String where, Throwable e) {
        final Context app = c.getApplicationContext(); final String st = where + ": " + App.stack(e);
        prefs(c).edit().putString("problema", where + ": " + e).apply();
        new Thread(() -> App.report(app, st, "errore gestito")).start();
    }

    /** Prossima sveglia: ogni ora piena dalle 9 alle 18, lunedì-venerdì (funziona anche col telefono in standby). */
    static long nextAlarm() {
        Calendar k = Calendar.getInstance(); k.set(Calendar.MINUTE, 0); k.set(Calendar.SECOND, 0); k.set(Calendar.MILLISECOND, 0);
        k.add(Calendar.HOUR_OF_DAY, 1);
        for (int i = 0; i < 24 * 8; i++) {
            int h = k.get(Calendar.HOUR_OF_DAY), d = k.get(Calendar.DAY_OF_WEEK);
            if (h >= 9 && h <= 18 && d != Calendar.SATURDAY && d != Calendar.SUNDAY) break;
            k.add(Calendar.HOUR_OF_DAY, 1);
        }
        return k.getTimeInMillis();
    }

    static void scheduleAlarm(Context c) {
        if (prefs(c).getString("token", null) == null) return;
        AlarmManager am = c.getSystemService(AlarmManager.class);
        PendingIntent pi = PendingIntent.getBroadcast(c, 7, new Intent(c, Alarm.class), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        long at = nextAlarm();
        am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        prefs(c).edit().putLong("nextAlarm", at).apply();
    }

    static void cancelAll(Context c) {
        try {
        c.getSystemService(JobScheduler.class).cancelAll();
        PendingIntent pi = PendingIntent.getBroadcast(c, 7, new Intent(c, Alarm.class), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        c.getSystemService(AlarmManager.class).cancel(pi);
        } catch (Throwable e) { problem(c, "stop", e); }
    }

    static void syncSoon(Context c) {
        if (prefs(c).getString("token", null) == null) return;
        try {
        JobScheduler js = c.getSystemService(JobScheduler.class);
        js.schedule(new JobInfo.Builder(JOB_NOW, new ComponentName(c, SyncJob.class)).setMinimumLatency(8000)
                .setOverrideDeadline(60000).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).build());
        } catch (Throwable e) { problem(c, "invio dopo chiamata", e); }
    }
}
