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
    static final int FILE_REQ = 41, MIC_REQ = 42;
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
            @Override public void onPageFinished(WebView v, String url) { CookieManager.getInstance().flush(); autoPair(url); }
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
        setContentView(web);
        if (b != null) web.restoreState(b);
        else web.loadUrl(Ponte.BASE + "/");
    }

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
        requestPermissions(new String[]{android.Manifest.permission.READ_CALL_LOG, android.Manifest.permission.READ_PHONE_STATE}, 1);
    }
    @Override public void onRequestPermissionsResult(int rq, String[] p, int[] g) {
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
    @Override protected void onSaveInstanceState(Bundle o) { super.onSaveInstanceState(o); web.saveState(o); }
    @Override protected void onPause() { super.onPause(); CookieManager.getInstance().flush(); }
    @Override public void onBackPressed() { if (web.canGoBack()) web.goBack(); else super.onBackPressed(); }
}
