package it.ponte.chiamate;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.IntentFilter;
import android.database.Cursor;
import android.os.Handler;
import android.os.Looper;
import android.provider.CallLog;
import android.telephony.TelephonyManager;
import org.json.JSONObject;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

/** Ponte come app: il sito a tutto schermo, con login ricordato, chiamate dirette e caricamento foto. */
public class WebActivity extends Activity {
    WebView web;
    ValueCallback<Uri[]> fileCb;
    static final int FILE_REQ = 41, MIC_REQ = 42, CALL_REQ = 43;
    PermissionRequest micReq;

    @SuppressLint("SetJavaScriptEnabled")
    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        Window w = getWindow(); w.setStatusBarColor(Color.BLACK); w.setNavigationBarColor(Color.BLACK);
        web = new WebView(this);
        web.setBackgroundColor(Color.BLACK);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setUserAgentString(s.getUserAgentString() + " PonteApp/1 PonteVer/" + App.versione(this));
        CookieManager.getInstance().setAcceptCookie(true);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) { return open(r.getUrl()); }
            @Override public void onPageFinished(WebView v, String url) { CookieManager.getInstance().flush(); autoPair(url); pcDaNotifica(); }
        });
        web.setWebChromeClient(new WebChromeClient() {
            /** Nota vocale: Ponte chiede il microfono; lo diamo solo a Ponte, chiedendo prima il permesso ad Android. */
            @Override public void onPermissionRequest(PermissionRequest r) {
                runOnUiThread(() -> {
                    boolean mine = r.getOrigin() != null && Ponte.BASE.endsWith(String.valueOf(r.getOrigin().getHost()));
                    boolean audio = false; for (String x : r.getResources()) if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(x)) audio = true;
                    if (!mine || !audio) { r.deny(); return; }
                    if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED) { r.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE}); return; }
                    if (micReq != null) micReq.deny();
                    micReq = r;
                    requestPermissions(new String[]{android.Manifest.permission.RECORD_AUDIO}, MIC_REQ);
                });
            }
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCb != null) fileCb.onReceiveValue(null);
                fileCb = cb;
                try { startActivityForResult(p.createIntent(), FILE_REQ); } catch (ActivityNotFoundException e) { fileCb = null; return false; }
                return true;
            }
        });
        web.addJavascriptInterface(new Bridge(), "PonteNative");
        web.setDownloadListener((url, ua, cd, mime, len) -> { try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url))); } catch (Throwable ignored) {} });
        if (android.os.Build.VERSION.SDK_INT >= 33) registerReceiver(phoneRx, new IntentFilter(TelephonyManager.ACTION_PHONE_STATE_CHANGED), Context.RECEIVER_EXPORTED);
        else registerReceiver(phoneRx, new IntentFilter(TelephonyManager.ACTION_PHONE_STATE_CHANGED));
        setContentView(web);
        if (b != null) web.restoreState(b);
        else web.loadUrl(Ponte.BASE + "/");
        leggiIntent(getIntent());
        Ascolto.avvia(this);
    }

    // ---------- 📞 dal computer arrivato con la notifica dell'app: la pagina mostra la scheda (o chiama, se l'SDR ha toccato "Chiama") ----------
    String pcJs = null;
    void leggiIntent(Intent i) {
        if (i == null || i.getStringExtra("pcCall") == null) return;
        pcJs = "window.pontePcCall&&window.pontePcCall(" + i.getStringExtra("pcCall") + "," + i.getBooleanExtra("pcVai", false) + ")";
        i.removeExtra("pcCall");
        Ascolto.togliNotifica(this);
    }
    void pcDaNotifica() {
        if (pcJs == null || !mineUrl() || String.valueOf(web.getUrl()).contains("/login")) return;
        final String js = pcJs; pcJs = null;
        ui.postDelayed(() -> web.evaluateJavascript(js, null), 400);
    }
    @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); setIntent(i); leggiIntent(i); pcDaNotifica(); }

    boolean pairing = false;
    /** Appena entrato in Ponte, il telefono si abbina da solo per mandare chiamate e durate; poi chiede il permesso al registro. */
    void autoPair(String url) {
        if (pairing || url == null || url.contains("/login") || url.contains("/imposta-password")) return;
        if (Ponte.prefs(this).getString("token", null) != null) return;
        final String ck = CookieManager.getInstance().getCookie(Ponte.BASE);
        if (ck == null || !ck.contains("sid=")) return;
        pairing = true;
        new Thread(() -> {
            try { Ponte.pairSession(this, ck); }
            catch (Throwable e) { Ponte.problem(this, "abbinamento app", e); }
            finally { pairing = false; }
        }).start();
    }
    /** Tasto "Associa questo telefono": abbina (se serve) e chiede il permesso. */
    void associa() {
        final String ck = CookieManager.getInstance().getCookie(Ponte.BASE);
        new Thread(() -> {
            try { if (Ponte.prefs(this).getString("token", null) == null && ck != null) Ponte.pairSession(this, ck); }
            catch (Throwable e) { Ponte.problem(this, "associa", e); }
            runOnUiThread(() -> {
                if (Ponte.canRead(this)) android.widget.Toast.makeText(this, "Telefono associato", android.widget.Toast.LENGTH_SHORT).show();
                else { asked = false; askPerm(); }
            });
        }).start();
    }
    boolean asked = false;
    void askPerm() {
        if (asked || Ponte.canRead(this)) return; asked = true;
        requestPermissions(android.os.Build.VERSION.SDK_INT >= 33 ? new String[]{android.Manifest.permission.READ_CALL_LOG, android.Manifest.permission.READ_PHONE_STATE, "android.permission.POST_NOTIFICATIONS"} : new String[]{android.Manifest.permission.READ_CALL_LOG, android.Manifest.permission.READ_PHONE_STATE}, 1);
    }
    @Override public void onRequestPermissionsResult(int rq, String[] p, int[] g) {
        if (rq == CALL_REQ) return;
        if (rq == MIC_REQ) {
            if (micReq != null) {
                if (g.length > 0 && g[0] == android.content.pm.PackageManager.PERMISSION_GRANTED) micReq.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE}); else micReq.deny();
                micReq = null;
            }
            return;
        }
        if (Ponte.canRead(this)) { android.widget.Toast.makeText(this, "Telefono associato", android.widget.Toast.LENGTH_SHORT).show(); new Thread(() -> Ponte.sync(this, "abbinamento")).start(); }
    }

    /** Ponte resta nell'app; telefono, WhatsApp, mail e siti esterni si aprono con l'app giusta. */
    boolean open(Uri u) {
        String sc = u.getScheme() == null ? "" : u.getScheme();
        if ("/app/associa".equals(u.getPath()) && Ponte.BASE.endsWith(String.valueOf(u.getHost()))) { associa(); return true; }
        if ("/app/chiamate".equals(u.getPath()) && Ponte.BASE.endsWith(String.valueOf(u.getHost()))) { startActivity(new Intent(this, MainActivity.class)); return true; }
        if (String.valueOf(u.getPath()).endsWith(".apk")) { try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (ActivityNotFoundException e) {} return true; }
        if ((sc.equals("https") || sc.equals("http")) && Ponte.BASE.endsWith(String.valueOf(u.getHost()))) return false;
        try {
            Intent i = sc.equals("tel") ? new Intent(Intent.ACTION_DIAL, u) : new Intent(Intent.ACTION_VIEW, u);
            startActivity(i);
        } catch (ActivityNotFoundException e) { /* nessuna app per aprirlo */ }
        return true;
    }

    @Override protected void onActivityResult(int req, int res, Intent data) {
        if (req == FILE_REQ && fileCb != null) { fileCb.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(res, data)); fileCb = null; return; }
        super.onActivityResult(req, res, data);
    }
    // ---------- Workflow (sequenza di chiamate): Ponte chiede la chiamata, l'app la fa e dice a Ponte quando finisce ----------
    final Handler ui = new Handler(Looper.getMainLooper());
    String seqNum = null, seqId = null, pendingJs = null; long seqStart = 0; boolean seqOffhook = false;

    boolean mineUrl() { String u = web.getUrl(); return u != null && Uri.parse(u).getHost() != null && Ponte.BASE.endsWith(Uri.parse(u).getHost()); }

    class Bridge {
        @JavascriptInterface public String ver() { return App.versione(WebActivity.this); }
        /** "ok" se l'app può leggere il registro chiamate, "no" se manca il permesso, "nopair" se il telefono non è abbinato. */
        @JavascriptInterface public String permesso() { if (Ponte.prefs(WebActivity.this).getString("token", null) == null) return "nopair"; return Ponte.canRead(WebActivity.this) ? "ok" : "no"; }
        /** Ultimo stato dell'invio chiamate (es. "10/12 11:02 · Invio automatico riuscito ..."). */
        @JavascriptInterface public String statoInvio() { return Ponte.prefs(WebActivity.this).getString("last", ""); }
        /** Apre la pagina di Ponte nelle impostazioni di Android (permessi, menu ⋮ per le impostazioni con restrizioni). */
        @JavascriptInterface public void impostazioni() { ui.post(() -> { try { startActivity(new Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))); } catch (Exception e) { } }); }
        /** Chiede di nuovo il permesso e, se c'è, manda subito il registro. */
        @JavascriptInterface public void riprova() { ui.post(() -> { asked = false; askPerm(); if (Ponte.canRead(WebActivity.this)) new Thread(() -> Ponte.sync(WebActivity.this, "manuale")).start(); }); }
        /** Chiama subito il numero (permesso CALL_PHONE); senza permesso apre il compositore. Risponde "call", "dial" o "no". */
        @JavascriptInterface public String chiama(String num, String id) { return chiamaInfo(num, id, null, null); }
        /** Come chiama, e durante la chiamata una notifica dice chi è, l'azienda e perché lo chiami. */
        @JavascriptInterface public String chiamaInfo(String num, String id, final String titolo, final String testo) {
            final String[] out = {"no"};
            if (num == null || num.replaceAll("[^0-9+]", "").length() < 5) return "no";
            final String n = num.replaceAll("[^0-9+*#]", "");
            final boolean can = checkSelfPermission(android.Manifest.permission.CALL_PHONE) == android.content.pm.PackageManager.PERMISSION_GRANTED;
            ui.post(() -> {
                if (!mineUrl()) return;
                seqNum = n; seqId = id; seqStart = System.currentTimeMillis(); seqOffhook = false; pendingJs = null;
                if (titolo != null) avviso(titolo, testo);
                try {
                    if (can) startActivity(new Intent(Intent.ACTION_CALL, Uri.parse("tel:" + Uri.encode(n))));
                    else { requestPermissions(android.os.Build.VERSION.SDK_INT >= 33 ? new String[]{android.Manifest.permission.CALL_PHONE, "android.permission.POST_NOTIFICATIONS"} : new String[]{android.Manifest.permission.CALL_PHONE}, CALL_REQ); startActivity(new Intent(Intent.ACTION_DIAL, Uri.parse("tel:" + Uri.encode(n)))); }
                } catch (Throwable e) { Ponte.problem(WebActivity.this, "workflow chiama", e); seqNum = null; }
            });
            return can ? "call" : "dial";
        }
        @JavascriptInterface public void annulla() { ui.post(() -> { seqNum = null; seqId = null; pendingJs = null; togliAvviso(); }); }
        @JavascriptInterface public void ricevuto(String id) { ui.post(() -> { if (pendingJs != null && pendingJs.contains("\"" + id + "\"")) pendingJs = null; }); }
    }

    final BroadcastReceiver phoneRx = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) {
            try {
                String st = i.getStringExtra(TelephonyManager.EXTRA_STATE);
                if (seqNum == null) return;
                if (TelephonyManager.EXTRA_STATE_OFFHOOK.equals(st)) seqOffhook = true;
                else if (TelephonyManager.EXTRA_STATE_IDLE.equals(st) && seqOffhook) {
                    final String num = seqNum, id = seqId; final long t0 = seqStart; seqNum = null; seqId = null; seqOffhook = false;
                    ui.postDelayed(() -> fineChiamata(num, id, t0), 1500); // il registro si aggiorna un attimo dopo
                }
            } catch (Throwable e) { Ponte.problem(WebActivity.this, "workflow stato", e); }
        }
    };

    static final int NOTIF_ID = 7101;
    void avviso(String titolo, String testo) {
        try {
            android.app.NotificationManager nm = (android.app.NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (android.os.Build.VERSION.SDK_INT >= 26) nm.createNotificationChannel(new android.app.NotificationChannel("workflow", "Chiamata in corso", android.app.NotificationManager.IMPORTANCE_HIGH));
            Intent back = new Intent(this, WebActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            android.app.PendingIntent pi = android.app.PendingIntent.getActivity(this, 0, back, android.app.PendingIntent.FLAG_IMMUTABLE | android.app.PendingIntent.FLAG_UPDATE_CURRENT);
            android.app.Notification.Builder b = android.os.Build.VERSION.SDK_INT >= 26 ? new android.app.Notification.Builder(this, "workflow") : new android.app.Notification.Builder(this);
            b.setSmallIcon(android.R.drawable.sym_action_call).setContentTitle(titolo).setContentText(testo == null ? "" : testo)
                .setStyle(new android.app.Notification.BigTextStyle().bigText(testo == null ? "" : testo)).setOngoing(true).setContentIntent(pi)
                .setCategory(android.app.Notification.CATEGORY_CALL).setPriority(android.app.Notification.PRIORITY_HIGH)
                .setVisibility(android.app.Notification.VISIBILITY_PUBLIC);
            if (android.os.Build.VERSION.SDK_INT >= 26) b.setTimeoutAfter(20 * 60000); // non resta appesa se la chiamata non chiude
            nm.notify(NOTIF_ID, b.build());
        } catch (Throwable e) { Ponte.problem(this, "workflow avviso", e); }
    }
    void togliAvviso() { try { ((android.app.NotificationManager) getSystemService(NOTIFICATION_SERVICE)).cancel(NOTIF_ID); } catch (Throwable ignored) {} }

    void fineChiamata(String num, String id, long t0) {
        togliAvviso();
        long dur = -1;
        try {
            if (Ponte.canRead(this)) {
                String tail = num.replaceAll("[^0-9]", ""); if (tail.length() > 9) tail = tail.substring(tail.length() - 9);
                String[] cols = {CallLog.Calls.NUMBER, CallLog.Calls.DURATION};
                try (Cursor cur = getContentResolver().query(CallLog.Calls.CONTENT_URI, cols, CallLog.Calls.DATE + ">? AND " + CallLog.Calls.TYPE + "=?",
                        new String[]{String.valueOf(t0 - 10000), String.valueOf(CallLog.Calls.OUTGOING_TYPE)}, CallLog.Calls.DATE + " DESC")) {
                    while (cur != null && cur.moveToNext()) { String n = String.valueOf(cur.getString(0)).replaceAll("[^0-9]", ""); if (n.endsWith(tail)) { dur = cur.getLong(1); break; } }
                }
            }
        } catch (Throwable e) { Ponte.problem(this, "workflow registro", e); }
        try {
            JSONObject o = new JSONObject(); o.put("id", id); o.put("dur", dur); o.put("fine", System.currentTimeMillis());
            pendingJs = "window.ponteFineChiamata&&window.ponteFineChiamata(" + o + ")";
            web.evaluateJavascript(pendingJs, null);
        } catch (Throwable e) { Ponte.problem(this, "workflow fine", e); }
        new Thread(() -> Ponte.sync(this, "workflow")).start();
    }
    boolean notifAsked = false;
    @Override protected void onResume() { super.onResume(); Ascolto.davanti = true; Ascolto.togliNotifica(this); Ascolto.avvia(this);
        if (android.os.Build.VERSION.SDK_INT >= 33 && !notifAsked && Ponte.canRead(this) && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != android.content.pm.PackageManager.PERMISSION_GRANTED) { notifAsked = true; requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, CALL_REQ); }
        if (pendingJs != null) web.evaluateJavascript(pendingJs, null);
        // tornando dalle impostazioni col permesso appena dato: invio subito
        if (Ponte.canRead(this) && Ponte.prefs(this).getString("token", null) != null) new Thread(() -> Ponte.sync(this, "riapertura")).start();
        web.evaluateJavascript("window.ponteCheckPerm&&window.ponteCheckPerm()", null); }
    @Override protected void onDestroy() { try { unregisterReceiver(phoneRx); } catch (Throwable ignored) {} super.onDestroy(); }

    @Override protected void onSaveInstanceState(Bundle o) { super.onSaveInstanceState(o); web.saveState(o); }
    @Override protected void onPause() { super.onPause(); Ascolto.davanti = false; CookieManager.getInstance().flush(); }
    @Override public void onBackPressed() { if (web.canGoBack()) web.goBack(); else super.onBackPressed(); }
}
