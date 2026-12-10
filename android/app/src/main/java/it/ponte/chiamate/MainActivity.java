package it.ponte.chiamate;

import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/** Schermata unica: accesso con email e password di Ponte, permesso al registro, stato degli invii. */
public class MainActivity extends Activity {
    static final int VIOLA = 0xFF783AFB;
    LinearLayout box;

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        ScrollView sv = new ScrollView(this);
        box = new LinearLayout(this); box.setOrientation(LinearLayout.VERTICAL);
        int p = dp(22); box.setPadding(p, dp(40), p, p);
        sv.addView(box); sv.setBackgroundColor(0xFFF6F7FB);
        setContentView(sv);
    }

    @Override protected void onResume() { super.onResume(); safeDraw(); }
    /** È una schermata di servizio: quando esci non resta sopra Ponte, così l'app si riapre sempre sul CRM. */
    @Override protected void onStop() { super.onStop(); if (!isChangingConfigurations()) finish(); }

    /** Se qualcosa va storto mostra l'errore invece di chiudere l'app, e lo segnala a Ponte. */
    void safeDraw() {
        try { draw(); }
        catch (Throwable e) {
            Ponte.problem(this, "schermata", e);
            try { box.removeAllViews(); text("Ponte Chiamate", 26, true, 0xFF15151F); text("Si è verificato un errore: " + e, 14, false, 0xFFB3261E); text("Il dettaglio è stato inviato a Ponte.", 14, false, 0xFF666677);
                button("Riprova", true, v -> safeDraw()); button("Esci (scollega questo telefono)", false, v -> { Ponte.prefs(this).edit().remove("token").commit(); safeDraw(); }); } catch (Throwable ignored) {}
        }
    }

    int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    TextView text(String s, int size, boolean bold, int color) {
        TextView t = new TextView(this); t.setText(s); t.setTextSize(size); t.setTextColor(color);
        if (bold) t.setTypeface(Typeface.DEFAULT_BOLD);
        t.setPadding(0, dp(6), 0, dp(6)); box.addView(t); return t;
    }

    Button button(String s, boolean primary, View.OnClickListener l) {
        Button bt = new Button(this); bt.setText(s); bt.setAllCaps(false); bt.setTextSize(16);
        GradientDrawable g = new GradientDrawable(); g.setCornerRadius(dp(12));
        if (primary) { g.setColor(VIOLA); bt.setTextColor(Color.WHITE); } else { g.setColor(Color.WHITE); g.setStroke(dp(1), 0xFFDDDDE5); bt.setTextColor(0xFF222222); }
        bt.setBackground(g);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(52)); lp.topMargin = dp(10);
        bt.setLayoutParams(lp); bt.setOnClickListener(l); box.addView(bt); return bt;
    }

    EditText field(String hint, int type) {
        EditText e = new EditText(this); e.setHint(hint); e.setInputType(type); e.setSingleLine(true);
        GradientDrawable g = new GradientDrawable(); g.setCornerRadius(dp(10)); g.setColor(Color.WHITE); g.setStroke(dp(1), 0xFFDDDDE5);
        e.setBackground(g); e.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT); lp.topMargin = dp(10);
        e.setLayoutParams(lp); box.addView(e); return e;
    }

    void draw() {
        box.removeAllViews();
        SharedPreferences pr = Ponte.prefs(this);
        text("Ponte Chiamate", 26, true, 0xFF15151F).setGravity(Gravity.START);
        button("← Apri Ponte", true, v -> { startActivity(new Intent(this, WebActivity.class).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)); finish(); });
        text("Manda a Ponte il registro delle chiamate (durata e risposta): resta salvato su Ponte anche se lo cancelli dal telefono.", 15, false, 0xFF666677);
        String token = pr.getString("token", null);
        if (token == null) {
            text("Accedi con il tuo account Ponte", 17, true, 0xFF15151F);
            EditText u = field("Email", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS);
            EditText pw = field("Password", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            TextView msg = text("", 14, false, 0xFFB3261E);
            button("Accedi", true, v -> {
                String user = u.getText().toString().trim(), pass = pw.getText().toString();
                if (user.isEmpty() || pass.isEmpty()) { msg.setText("Scrivi email e password"); return; }
                v.setEnabled(false); msg.setText("Accesso in corso…");
                new Thread(() -> {
                    String err = null;
                    try { Ponte.pair(this, user, pass); } catch (Ponte.PonteError e) { err = e.getMessage(); } catch (Throwable e) { err = "Errore durante l'accesso: " + e; Ponte.problem(this, "accesso", e); }
                    final String fe = err;
                    runOnUiThread(() -> { if (fe != null) { msg.setText(fe); v.setEnabled(true); } else { safeDraw(); try { askPermission(); } catch (Throwable e) { Ponte.problem(this, "permesso", e); } } });
                }).start();
            });
            return;
        }
        text("Collegato come " + pr.getString("name", ""), 17, true, 0xFF15151F);
        if (!Ponte.canRead(this)) {
            text("Serve il permesso al registro chiamate per leggere durata e risposta.", 15, false, 0xFFB3261E);
            button("Consenti accesso al registro chiamate", true, v -> askPermission());
            button("Apri le impostazioni dell'app", false, v -> startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null))));
            text("Se Android dice che l'impostazione è soggetta a restrizioni: Impostazioni › App › Ponte Chiamate › menu ⋮ in alto › Consenti impostazioni con restrizioni. Poi torna qui.", 13, false, 0xFF666677);
        } else {
            Ponte.schedule(this);
            text("✓ Accesso al registro chiamate attivo. Invia da solo dopo ogni chiamata e ogni ora dalle 9 alle 18 (lun-ven), anche con l'app chiusa.", 15, false, 0xFF1E7B3A);
            long na = pr.getLong("nextAlarm", 0);
            if (na > 0) text("Prossimo invio automatico: " + new java.text.SimpleDateFormat("EEE dd/MM HH:mm", java.util.Locale.ITALY).format(new java.util.Date(na)), 14, false, 0xFF444455);
            PowerManager pm = getSystemService(PowerManager.class);
            if (!pm.isIgnoringBatteryOptimizations(getPackageName())) {
                text("Per gli invii automatici togli l'app dal risparmio batteria.", 15, false, 0xFFB3261E);
                button("Consenti l'uso in background", true, v -> {
                    try { startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()))); }
                    catch (Exception e) { startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getPackageName(), null))); }
                });
                text("Su Samsung: Impostazioni › Batteria › Limiti utilizzo in background: Ponte Chiamate non deve essere tra le app in sospensione.", 13, false, 0xFF666677);
            } else text("✓ Uso in background consentito", 14, false, 0xFF1E7B3A);
        }
        String prob = pr.getString("problema", null);
        if (prob != null) text("Ultimo problema segnalato: " + prob, 12, false, 0xFF996600);
        TextView st = text("Ultimo invio: " + pr.getString("last", "ancora nessuno"), 14, false, 0xFF444455);
        button("Invia adesso", false, v -> {
            v.setEnabled(false); st.setText("Invio in corso…");
            new Thread(() -> { Ponte.sync(this); runOnUiThread(this::safeDraw); }).start();
        });
        button("Esci (scollega questo telefono)", false, v -> { pr.edit().remove("token").commit(); Ponte.cancelAll(this); safeDraw(); });
    }

    void askPermission() {
        if (!Ponte.canRead(this)) requestPermissions(new String[]{android.Manifest.permission.READ_CALL_LOG, android.Manifest.permission.READ_PHONE_STATE}, 1);
    }

    @Override public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        if (Ponte.canRead(this)) { Ponte.schedule(this); new Thread(() -> { Ponte.sync(this); runOnUiThread(this::safeDraw); }).start(); }
        safeDraw();
    }
}
