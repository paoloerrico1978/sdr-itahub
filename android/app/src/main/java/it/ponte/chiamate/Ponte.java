package it.ponte.chiamate;

import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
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
import java.util.Date;
import java.util.Locale;

/** Logica comune: abbinamento, lettura del registro chiamate, invio a Ponte. */
final class Ponte {
    static final String BASE = "https://sdr-itahub-production.up.railway.app";
    static final int JOB_PERIODIC = 1, JOB_NOW = 2;

    static SharedPreferences prefs(Context c) { return c.getSharedPreferences("ponte", Context.MODE_PRIVATE); }

    static JSONObject post(String path, JSONObject body, String token) throws Exception {
        HttpURLConnection h = (HttpURLConnection) new URL(BASE + path).openConnection();
        h.setConnectTimeout(15000); h.setReadTimeout(30000);
        h.setRequestMethod("POST"); h.setDoOutput(true);
        h.setRequestProperty("Content-Type", "application/json");
        if (token != null) h.setRequestProperty("Authorization", "Bearer " + token);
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
                .putLong("since", System.currentTimeMillis() - 7L * 86400000L).apply();
        schedule(c);
    }

    static boolean canRead(Context c) { return c.checkSelfPermission(android.Manifest.permission.READ_CALL_LOG) == PackageManager.PERMISSION_GRANTED; }

    /** Manda le chiamate dall'ultimo invio (con un giorno di margine: Ponte scarta i doppioni). Ritorna un messaggio di stato. */
    static synchronized String sync(Context c) {
        SharedPreferences p = prefs(c);
        String token = p.getString("token", null);
        if (token == null) return "Non collegato";
        if (!canRead(c)) return save(c, "Manca il permesso al registro chiamate");
        long since = p.getLong("since", System.currentTimeMillis() - 7L * 86400000L);
        long from = since - 86400000L, maxTs = since;
        JSONArray calls = new JSONArray();
        String[] cols = {CallLog.Calls.NUMBER, CallLog.Calls.DATE, CallLog.Calls.DURATION, CallLog.Calls.TYPE};
        try (Cursor cur = c.getContentResolver().query(CallLog.Calls.CONTENT_URI, cols, CallLog.Calls.DATE + ">?",
                new String[]{String.valueOf(from)}, CallLog.Calls.DATE + " ASC")) {
            if (cur != null) while (cur.moveToNext() && calls.length() < 500) {
                JSONObject x = new JSONObject();
                x.put("n", cur.getString(0)); long t = cur.getLong(1); x.put("t", t); x.put("d", cur.getLong(2)); x.put("ty", cur.getInt(3));
                calls.put(x); if (t > maxTs) maxTs = t;
            }
        } catch (Exception e) { return save(c, "Errore lettura registro: " + e.getMessage()); }
        try {
            JSONObject b = new JSONObject(); b.put("calls", calls);
            JSONObject r = post("/api/calllog/upload", b, token);
            p.edit().putLong("since", maxTs).apply();
            return save(c, "Inviate a Ponte: " + r.optInt("matched") + " nuove chiamate ai contatti (" + calls.length() + " lette)");
        } catch (PonteError e) {
            if (e.code == 401) { p.edit().remove("token").apply(); return save(c, "Collegamento scaduto: rientra con email e password"); }
            return save(c, "Errore: " + e.getMessage());
        } catch (Exception e) { return save(c, "Invio non riuscito, riprovo più tardi (" + e + ")"); }
    }

    static String save(Context c, String msg) {
        String when = new SimpleDateFormat("dd/MM HH:mm", Locale.ITALY).format(new Date());
        prefs(c).edit().putString("last", when + " · " + msg).apply();
        return msg;
    }

    static void schedule(Context c) {
        JobScheduler js = c.getSystemService(JobScheduler.class);
        ComponentName cn = new ComponentName(c, SyncJob.class);
        js.schedule(new JobInfo.Builder(JOB_PERIODIC, cn).setPeriodic(15 * 60 * 1000L)
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true).build());
    }

    static void syncSoon(Context c) {
        if (prefs(c).getString("token", null) == null) return;
        JobScheduler js = c.getSystemService(JobScheduler.class);
        js.schedule(new JobInfo.Builder(JOB_NOW, new ComponentName(c, SyncJob.class)).setMinimumLatency(8000)
                .setOverrideDeadline(60000).setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).build());
    }
}
