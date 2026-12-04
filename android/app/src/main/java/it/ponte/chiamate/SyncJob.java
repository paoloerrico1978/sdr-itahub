package it.ponte.chiamate;

import android.app.job.JobParameters;
import android.app.job.JobService;

/** Invio periodico (ogni 15 minuti) e dopo ogni chiamata. */
public class SyncJob extends JobService {
    @Override public boolean onStartJob(JobParameters params) {
        new Thread(() -> { try { Ponte.sync(getApplicationContext(), "automatico"); } catch (Throwable e) { Ponte.problem(getApplicationContext(), "job", e); } jobFinished(params, false); }).start();
        return true;
    }
    @Override public boolean onStopJob(JobParameters params) { return true; }
}
