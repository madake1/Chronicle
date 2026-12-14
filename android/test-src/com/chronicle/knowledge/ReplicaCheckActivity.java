package com.chronicle.knowledge;

import java.io.File;

// Run the real activity against the same isolated replica as the LAN instrumentation.
public final class ReplicaCheckActivity extends MainActivity {
    @Override public File getNoBackupFilesDir() {
        String lab = getIntent().getStringExtra("lab");
        if (lab == null || !lab.matches("[a-f0-9]{16}")) throw new IllegalArgumentException("Missing QA lab");
        return new File(getCacheDir(), "chronicle-lan-qa-" + lab);
    }

    @Override public File getDatabasePath(String name) {
        return new File(getNoBackupFilesDir(), name);
    }
}
