import AdmZip from "adm-zip";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3-multiple-ciphers";
import { afterEach, describe, expect, it } from "vitest";
import { configureAiSettingsStore } from "../server/aiSettings";
import { closeVault, createEncryptedVault, HEALTH_VAULT_SCHEMA_SQL, withDb, withWriteDb } from "../server/db";
import { importAppleHealthZip, importRunningCsv } from "../server/importAppleHealth";
import { auditLooseFiles, getAllowedCleanupPaths } from "../server/looseFilesCleanup";
import { createEncryptedBackup } from "../server/vaultExport";
import { migratePlaintextToEncrypted } from "../server/vaultMigration";

const tempDirs: string[] = [];

afterEach(() => {
  closeVault();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Milestone 2: Apple Health ZIP/CSV importer & Loose-Files Cleanup", () => {
  it("streams Apple Health export.zip (vitals, sleep, workouts, ECGs, FHIR) and deduplicates on re-import", async () => {
    const tmp = makeTempDir("hv-ah-");
    const dbPath = path.join(tmp, "health-vault.db");
    createEncryptedVault(dbPath, "ah-secret");

    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      "<HealthData>",
      '  <Record type="HKQuantityTypeIdentifierRestingHeartRate" sourceName="Apple Watch" unit="count/min" startDate="2026-10-01 07:00:00 -0400" endDate="2026-10-01 07:05:00 -0400" value="54"/>',
      '  <Record type="HKQuantityTypeIdentifierStepCount" sourceName="iPhone" unit="count" startDate="2026-10-01 10:00:00 -0400" endDate="2026-10-01 10:30:00 -0400" value="1500"/>',
      '  <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Apple Watch" startDate="2026-10-01 00:00:00 -0400" endDate="2026-10-01 03:30:00 -0400" value="HKCategoryValueSleepAnalysisAsleepCore"/>',
      '  <Record type="HKCategoryTypeIdentifierSleepAnalysis" sourceName="Apple Watch" startDate="2026-10-01 03:00:00 -0400" endDate="2026-10-01 06:30:00 -0400" value="HKCategoryValueSleepAnalysisAsleepREM"/>',
      '  <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="30" durationUnit="min" totalDistance="3.1" totalDistanceUnit="mi" totalEnergyBurned="320" sourceName="Apple Watch" startDate="2026-10-01 08:00:00 -0400">',
      '    <WorkoutStatistics type="HKQuantityTypeIdentifierHeartRate" average="142" unit="count/min"/>',
      "  </Workout>",
      "</HealthData>",
    ].join("\n");

    const ecgCsv = [
      "Name,Test User",
      "Date of Birth,01-Jan-1980",
      "Recorded Date,2026-10-02 09:15:00 -0400",
      "Classification,Sinus Rhythm",
      "Average Heart Rate,58 BPM",
      "Symptoms,None",
      "Device,Watch7,1",
    ].join("\n");

    const fhirObs = JSON.stringify({
      resourceType: "Observation",
      code: { text: "LDL Cholesterol", coding: [{ system: "http://loinc.org", code: "18262-6" }] },
      effectiveDateTime: "2026-10-03T10:00:00Z",
      valueQuantity: { value: 92, unit: "mg/dL" },
      referenceRange: [{ low: { value: 0 }, high: { value: 99 }, text: "0-99" }],
    });

    const fhirImm = JSON.stringify({
      resourceType: "Immunization",
      vaccineCode: { text: "Influenza Vaccine" },
      occurrenceDateTime: "2026-10-04",
    });

    const zip = new AdmZip();
    zip.addFile("apple_health_export/export.xml", Buffer.from(xml, "utf8"));
    zip.addFile("apple_health_export/electrocardiograms/ecg_2026-10-02.csv", Buffer.from(ecgCsv, "utf8"));
    zip.addFile("apple_health_export/clinical-records/obs-1.json", Buffer.from(fhirObs, "utf8"));
    zip.addFile("apple_health_export/clinical-records/imm-1.json", Buffer.from(fhirImm, "utf8"));
    const zipPath = path.join(tmp, "export.zip");
    zip.writeZip(zipPath);

    const res1 = await importAppleHealthZip(zipPath);
    expect(res1.skippedDuplicate).toBe(false);
    expect(res1.rawVitalsAdded).toBe(1);
    expect(res1.workoutsAdded).toBe(1);
    expect(res1.ecgsAdded).toBe(1);
    expect(res1.fhirRowsAdded).toBe(2);

    const stats = withDb((db) => ({
      sleep: db
        .prepare("SELECT val_avg FROM apple_health_daily WHERE metric = 'SleepHours' AND day = '2026-10-01'")
        .get() as { val_avg: number },
      rhr: db
        .prepare("SELECT val_avg FROM apple_health_daily WHERE metric = 'RestingHeartRate' AND day = '2026-10-01'")
        .get() as { val_avg: number },
      steps: db
        .prepare("SELECT val_sum FROM apple_health_daily WHERE metric = 'StepCount' AND day = '2026-10-01'")
        .get() as { val_sum: number },
      wo: db
        .prepare("SELECT activity_type, avg_hr FROM workouts")
        .get() as { activity_type: string; avg_hr: number },
      lab: db
        .prepare("SELECT canonical_name, value_num FROM lab_results")
        .get() as { canonical_name: string; value_num: number },
    }));

    expect(stats.sleep.val_avg).toBeCloseTo(6.5, 2); // overlapping 00:00–03:30 + 03:00–06:30 merged = 6.5h
    expect(stats.rhr.val_avg).toBe(54);
    expect(stats.steps.val_sum).toBe(1500);
    expect(stats.wo.activity_type).toBe("Running");
    expect(stats.wo.avg_hr).toBe(142);
    expect(stats.lab.canonical_name).toBe("LDL Cholesterol");
    expect(stats.lab.value_num).toBe(92);

    // Re-importing same ZIP skips duplicate cleanly
    const res2 = await importAppleHealthZip(zipPath);
    expect(res2.skippedDuplicate).toBe(true);
    expect(res2.totalRowsAdded).toBe(0);
  });

  it("imports Running cardioActivities CSV into workouts", async () => {
    const tmp = makeTempDir("hv-run-");
    createEncryptedVault(path.join(tmp, "health-vault.db"), "run-secret");

    const csvPath = path.join(tmp, "cardioActivities.csv");
    fs.writeFileSync(
      csvPath,
      [
        "Date,Type,Distance (mi),Duration,Calories Burned,Average Heart Rate (bpm)",
        "2026-10-05 07:12:00,Running,4.2,35:30,410,148",
      ].join("\n"),
      "utf8"
    );

    const r1 = await importRunningCsv(csvPath);
    expect(r1.workoutsAdded).toBe(1);
    const r2 = await importRunningCsv(csvPath);
    expect(r2.workoutsAdded).toBe(0);
  });

  it("audits loose files by SHA-256, requires encrypted backup, and never flags encrypted backups", async () => {
    const tmp = makeTempDir("hv-clean-");
    configureAiSettingsStore({ dataDir: path.join(tmp, "appdata") });

    const vaultDir = path.join(tmp, "vault");
    const looseDir = path.join(tmp, "loose");
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(looseDir, { recursive: true });
    fs.mkdirSync(path.join(vaultDir, "extractions"), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, "extractions", "abc.json"), "{}");

    const goodPdf = Buffer.from("%PDF-1.4\ngood\n%%EOF\n");
    const goodPath = path.join(looseDir, "good.pdf");
    fs.writeFileSync(goodPath, goodPdf);
    const goodSha = crypto.createHash("sha256").update(goodPdf).digest("hex");

    const alteredPdf = Buffer.from("%PDF-1.4\noriginal\n%%EOF\n");
    const alteredPath = path.join(looseDir, "altered.pdf");
    fs.writeFileSync(alteredPath, alteredPdf);
    const alteredSha = crypto.createHash("sha256").update(alteredPdf).digest("hex");

    const srcDbPath = path.join(vaultDir, "health.db");
    const src = new Database(srcDbPath);
    src.exec(HEALTH_VAULT_SCHEMA_SQL);
    src
      .prepare(
        `INSERT INTO documents (id, sha256, source_path, source_origin, filename, file_ext, file_size, category, doc_type, ingested_at)
         VALUES (1, ?, ?, 'dropbox', 'good.pdf', '.pdf', ?, 'clinical', 'lab', '2026-01-01')`
      )
      .run(goodSha, goodPath, goodPdf.length);
    src
      .prepare(
        `INSERT INTO documents (id, sha256, source_path, source_origin, filename, file_ext, file_size, category, doc_type, ingested_at)
         VALUES (2, ?, ?, 'dropbox', 'altered.pdf', '.pdf', ?, 'clinical', 'lab', '2026-01-01')`
      )
      .run(alteredSha, alteredPath, alteredPdf.length);
    src.close();

    const encDbPath = path.join(vaultDir, "health-vault.db");
    await migratePlaintextToEncrypted({
      sourceDbPath: srcDbPath,
      targetDbPath: encDbPath,
      passphrase: "cleanup-password",
    });

    // Tamper with altered.pdf on disk AFTER migration
    fs.writeFileSync(alteredPath, Buffer.from("%PDF-1.4\nTAMPERED\n%%EOF\n"));

    // No encrypted backup yet -> blocked!
    const beforeBackup = auditLooseFiles();
    expect(beforeBackup.hasEncryptedBackup).toBe(false);
    expect(beforeBackup.readyForCleanup).toBe(false);
    expect(() => getAllowedCleanupPaths()).toThrow(/encrypted backup/i);

    // Create an encrypted backup + a legacy plaintext backup
    const backup = await createEncryptedBackup();
    const plainBackup = path.join(vaultDir, "backups", "health-legacy-plain.db");
    fs.copyFileSync(srcDbPath, plainBackup);

    const afterBackup = auditLooseFiles();
    expect(afterBackup.readyForCleanup).toBe(true);
    expect(afterBackup.encryptedBackupCount).toBe(1);
    expect(afterBackup.verifiedDocs.map((d) => d.filename)).toEqual(["good.pdf"]);
    expect(afterBackup.skippedUnverified.map((s) => s.filename)).toEqual(["altered.pdf"]);

    const sidecarPaths = afterBackup.legacySidecars.map((l) => path.resolve(l.path).toLowerCase());
    expect(sidecarPaths).toContain(path.resolve(srcDbPath).toLowerCase());
    expect(sidecarPaths).toContain(path.resolve(plainBackup).toLowerCase());
    expect(sidecarPaths).not.toContain(path.resolve(backup.path).toLowerCase());
    expect(sidecarPaths).not.toContain(path.resolve(encDbPath).toLowerCase());

    const allowed = getAllowedCleanupPaths();
    expect(allowed.has(path.resolve(goodPath).toLowerCase())).toBe(true);
    expect(allowed.has(path.resolve(alteredPath).toLowerCase())).toBe(false);
    expect(allowed.has(path.resolve(backup.path).toLowerCase())).toBe(false);

    // Verify helper withWriteDb still accessible
    expect(withWriteDb((db) => (db.prepare("SELECT COUNT(*) AS c FROM documents").get() as { c: number }).c)).toBe(2);
  });

  it("resolves FHIR DiagnosticReport narratives/labs and DocumentReference attachments into viewable docs", async () => {
    const tmp = makeTempDir("hv-fhir-docs-");
    const dbPath = path.join(tmp, "health-vault.db");
    createEncryptedVault(dbPath, "fhir-pass");

    const obsNarrative = {
      resourceType: "Observation",
      id: "obs-narr-1",
      code: { text: "Narrative" },
      valueString: "CT scan shows normal liver, spleen, and pancreas without acute abnormality.",
    };
    const obsImpression = {
      resourceType: "Observation",
      id: "obs-imp-1",
      code: { text: "Impression" },
      valueString: "No acute intra-abdominal pathology.",
    };
    const drCt = {
      resourceType: "DiagnosticReport",
      id: "dr-ct-1",
      status: "final",
      effectiveDateTime: "2025-12-17T10:00:00Z",
      code: { text: "CT ABDOMEN PELVIS WITHOUT IV CONTRAST" },
      resultsInterpreter: [{ display: "Dr. Sample Rad" }],
      result: [
        { display: "Narrative", reference: "Observation/obs-narr-1" },
        { display: "Impression", reference: "Observation/obs-imp-1" },
      ],
    };

    const obsWbc = {
      resourceType: "Observation",
      id: "obs-wbc-1",
      code: { text: "WBC" },
      valueQuantity: { value: 5.4, unit: "K/uL" },
      referenceRange: [{ low: { value: 4.0 }, high: { value: 11.0 } }],
    };
    const obsHgb = {
      resourceType: "Observation",
      id: "obs-hgb-1",
      code: { text: "Hemoglobin" },
      valueQuantity: { value: 14.2, unit: "g/dL" },
    };
    const drCbc = {
      resourceType: "DiagnosticReport",
      id: "dr-cbc-1",
      status: "final",
      effectiveDateTime: "2025-09-10T09:00:00Z",
      code: { text: "CBC and differential" },
      performer: [{ display: "Main Line Health Lab" }],
      result: [
        { display: "WBC", reference: "Observation/obs-wbc-1" },
        { display: "Hemoglobin", reference: "Observation/obs-hgb-1" },
      ],
    };

    const inlineHtml = "<p><strong>ED Note:</strong> Patient comfortable and stable.</p><p>Follow up with PCP.</p>";
    const docRefInline = {
      resourceType: "DocumentReference",
      id: "docref-inline-1",
      date: "2025-09-10T12:00:00Z",
      type: { text: "ED Provider Notes" },
      author: [{ display: "Jane Clinician, MD" }],
      custodian: { display: "Paoli Hospital" },
      content: [
        {
          attachment: {
            contentType: "text/html",
            data: Buffer.from(inlineHtml, "utf8").toString("base64"),
          },
        },
      ],
    };

    const docRefRemote = {
      resourceType: "DocumentReference",
      id: "docref-remote-1",
      date: "2025-09-14T12:00:00Z",
      type: { text: "ED Attestation Note" },
      custodian: { display: "Paoli Hospital" },
      content: [
        {
          attachment: {
            contentType: "text/html",
            url: "Binary/remote-only-id",
          },
        },
      ],
    };

    const zip = new AdmZip();
    zip.addFile("apple_health_export/clinical-records/Observation-narr.json", Buffer.from(JSON.stringify(obsNarrative)));
    zip.addFile("apple_health_export/clinical-records/Observation-imp.json", Buffer.from(JSON.stringify(obsImpression)));
    zip.addFile("apple_health_export/clinical-records/DiagnosticReport-ct.json", Buffer.from(JSON.stringify(drCt)));
    zip.addFile("apple_health_export/clinical-records/Observation-wbc.json", Buffer.from(JSON.stringify(obsWbc)));
    zip.addFile("apple_health_export/clinical-records/Observation-hgb.json", Buffer.from(JSON.stringify(obsHgb)));
    zip.addFile("apple_health_export/clinical-records/DiagnosticReport-cbc.json", Buffer.from(JSON.stringify(drCbc)));
    zip.addFile("apple_health_export/clinical-records/DocumentReference-inline.json", Buffer.from(JSON.stringify(docRefInline)));
    zip.addFile("apple_health_export/clinical-records/DocumentReference-remote.json", Buffer.from(JSON.stringify(docRefRemote)));
    const zipPath = path.join(tmp, "export.zip");
    zip.writeZip(zipPath);

    const res = await importAppleHealthZip(zipPath);
    expect(res.skippedDuplicate).toBe(false);
    expect(res.documentsAdded).toBe(3);

    const rows = withDb((db) => ({
      docs: db
        .prepare("SELECT id, title, doc_type, extracted_text, source_origin FROM documents ORDER BY id")
        .all() as Array<{ id: number; title: string; doc_type: string; extracted_text: string; source_origin: string }>,
      blobs: (db.prepare("SELECT COUNT(*) AS c FROM document_blobs").get() as { c: number }).c,
      events: db
        .prepare("SELECT category, title, findings, document_id FROM events ORDER BY event_date DESC, id")
        .all() as Array<{ category: string; title: string; findings: string; document_id: number | null }>,
    }));

    expect(rows.blobs).toBe(3);
    const ctDoc = rows.docs.find((d) => d.title.includes("CT Abdomen Pelvis without IV Contrast"));
    expect(ctDoc).toBeDefined();
    expect(ctDoc!.doc_type).toBe("imaging");
    expect(ctDoc!.source_origin).toBe("apple_health_fhir");
    expect(ctDoc!.extracted_text.indexOf("=== IMPRESSION ===")).toBeLessThan(
      ctDoc!.extracted_text.indexOf("=== NARRATIVE ===")
    );

    const cbcDoc = rows.docs.find((d) => d.title.includes("CBC and differential"));
    expect(cbcDoc).toBeDefined();
    expect(cbcDoc!.doc_type).toBe("lab");
    expect(cbcDoc!.extracted_text).toContain("WBC: 5.4 K/uL");

    const ctEvent = rows.events.find((e) => e.title === "CT ABDOMEN PELVIS WITHOUT IV CONTRAST");
    expect(ctEvent?.document_id).toBe(ctDoc!.id);
    expect(ctEvent?.findings).toBe("No acute intra-abdominal pathology.");

    const inlineEvent = rows.events.find((e) => e.title === "ED Provider Notes");
    expect(inlineEvent?.document_id).not.toBeNull();
    expect(inlineEvent?.findings).toContain("Patient comfortable and stable.");

    const remoteEvent = rows.events.find((e) => e.title === "ED Attestation Note");
    expect(remoteEvent?.document_id).toBeNull();
    expect(remoteEvent?.findings).toMatch(/reference only.*not bundled in export\.zip/i);
  });

  it("runs fast idempotent FHIR backfill when re-importing an already-imported export.zip with unlinked events", async () => {
    const tmp = makeTempDir("hv-fhir-backfill-");
    const dbPath = path.join(tmp, "health-vault.db");
    createEncryptedVault(dbPath, "backfill-pass");

    const obsNarrative = {
      resourceType: "Observation",
      id: "obs-bf-narr",
      code: { text: "Narrative" },
      valueString: "Detailed radiology findings text.",
    };
    const obsImpression = {
      resourceType: "Observation",
      id: "obs-bf-imp",
      code: { text: "Impression" },
      valueString: "Unremarkable study.",
    };
    const drCt = {
      resourceType: "DiagnosticReport",
      id: "dr-bf-ct",
      status: "final",
      effectiveDateTime: "2025-12-17",
      code: { text: "CT ABDOMEN PELVIS WITHOUT IV CONTRAST" },
      result: [
        { display: "Narrative", reference: "Observation/obs-bf-narr" },
        { display: "Impression", reference: "Observation/obs-bf-imp" },
      ],
    };

    const zip = new AdmZip();
    zip.addFile("apple_health_export/clinical-records/Observation-narr.json", Buffer.from(JSON.stringify(obsNarrative)));
    zip.addFile("apple_health_export/clinical-records/Observation-imp.json", Buffer.from(JSON.stringify(obsImpression)));
    zip.addFile("apple_health_export/clinical-records/DiagnosticReport-bf.json", Buffer.from(JSON.stringify(drCt)));
    const zipPath = path.join(tmp, "export.zip");
    zip.writeZip(zipPath);

    const zhash = crypto.createHash("sha256").update(fs.readFileSync(zipPath)).digest("hex");

    // Seed legacy state: export.zip already imported + unlinked stub DiagnosticReport event
    withWriteDb((db) => {
      db.prepare(
        "INSERT INTO ingest_runs (run_at, source, files_scanned, files_added, rows_added, notes) VALUES (?, 'apple_health', 1, 1, 1, ?)"
      ).run("2026-12-01T00:00:00Z", `file=export.zip, sha256=${zhash}`);
      db.prepare(
        `INSERT INTO events (person, event_date, category, title, findings, document_id, dedup_key)
         VALUES ('Patient', '2025-12-17', 'diagnosticreport', 'CT ABDOMEN PELVIS WITHOUT IV CONTRAST', 'FHIR DiagnosticReport (DiagnosticReport-bf.json)', NULL, 'legacy-python-key')`
      ).run();
    });

    const backfill = await importAppleHealthZip(zipPath);
    expect(backfill.skippedDuplicate).toBe(false);
    expect(backfill.documentsAdded).toBe(1);
    expect(backfill.eventsUpdated).toBe(1);

    const upgradedEvent = withDb(
      (db) =>
        db
          .prepare("SELECT findings, document_id FROM events WHERE dedup_key = 'legacy-python-key'")
          .get() as { findings: string; document_id: number | null }
    );
    expect(upgradedEvent.document_id).not.toBeNull();
    expect(upgradedEvent.findings).toBe("Unremarkable study.");

    // Re-running again with no unlinked events skips cleanly
    const secondRun = await importAppleHealthZip(zipPath);
    expect(secondRun.skippedDuplicate).toBe(true);
  });
});
