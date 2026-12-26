import { describe, expect, it } from "vitest";
import { detectPatientNamesFromText, maskPhi, unmaskPhi } from "../server/phiMasker";

describe("phiMasker", () => {
  it("masks SSN, EIN, MRN, Member ID, Policy #, Account #, and labeled DOB", () => {
    const sample = [
      "Patient SSN: 123-45-6789",
      "Employer EIN: 12-3456789",
      "MRN: A987654",
      "Member ID: HUM12345678",
      "Policy #: POL-998877",
      "Account Number: ACCT-554433",
      "DOB: 04/12/1970",
      "Lab Collection Date: 2026-03-15",
      "LDL Cholesterol: 112 mg/dL",
    ].join("\n");

    const res = maskPhi(sample);
    expect(res.maskedText).toContain("[SSN-1]");
    expect(res.maskedText).toContain("[EIN-1]");
    expect(res.maskedText).toContain("[MRN-1]");
    expect(res.maskedText).toContain("[MEMBER-ID-1]");
    expect(res.maskedText).toContain("[MEMBER-ID-2]");
    expect(res.maskedText).toContain("[ACCT-1]");
    expect(res.maskedText).toContain("[DOB-1]");
    expect(res.maskedText).not.toContain("123-45-6789");
    expect(res.maskedText).not.toContain("A987654");
    expect(res.maskedText).not.toContain("04/12/1970");
    // Clinical dates and lab values must remain intact
    expect(res.maskedText).toContain("Lab Collection Date: 2026-03-15");
    expect(res.maskedText).toContain("LDL Cholesterol: 112 mg/dL");
    expect(res.redactionCount).toBe(7);
  });

  it("masks phone, email, and street address only in strict mode", () => {
    const sample = "Call (215) 555-1234 or email pat@example.com at 123 Main Street";
    const normal = maskPhi(sample, { strict: false });
    expect(normal.redactionCount).toBe(0);

    const strict = maskPhi(sample, { strict: true });
    expect(strict.maskedText).toContain("[PHONE-1]");
    expect(strict.maskedText).toContain("[EMAIL-1]");
    expect(strict.maskedText).toContain("[ADDR-1]");
    expect(strict.redactionCount).toBe(3);
  });

  it("reuses the same token for duplicate sensitive values", () => {
    const res = maskPhi("SSN 123-45-6789 and again 123-45-6789");
    expect(res.redactionCount).toBe(1);
    expect(res.maskedText).toBe("SSN [SSN-1] and again [SSN-1]");
  });

  it("masks configured patient names, initials, and surnames while keeping clinicians intact", () => {
    const sample = [
      "Patient: Jordan Sample",
      "Lab report for SAMPLE, JORDAN A. (JAS)",
      "Ordered for J. Sample, review by Amy Walker, MD and Jill B. Cohen, D.O.",
      "Follow up note for Jordan.",
    ].join("\n");

    const res = maskPhi(sample, { patientNames: ["Jordan A. Sample (JAS)"] });
    expect(res.maskedText).not.toContain("Jordan");
    expect(res.maskedText).not.toContain("SAMPLE");
    expect(res.maskedText).not.toContain("JAS");
    expect(res.maskedText).toContain("[PATIENT-1]");
    // Clinicians remain readable
    expect(res.maskedText).toContain("Amy Walker, MD");
    expect(res.maskedText).toContain("Jill B. Cohen, D.O.");
  });

  it("auto-detects patient names from explicit headers only", () => {
    const header = [
      "Patient Information",
      "SAMPLE, JORDAN",
      "Patient Name: Alex Morgan",
      "Provider: Amy Walker, MD",
    ].join("\n");

    const detected = detectPatientNamesFromText(header);
    expect(detected).toContain("Jordan Sample");
    expect(detected).toContain("Alex Morgan");
    expect(detected.some((n) => /Walker/i.test(n))).toBe(false);

    const masked = maskPhi(header);
    expect(masked.maskedText).not.toContain("SAMPLE");
    expect(masked.maskedText).not.toContain("JORDAN");
    expect(masked.maskedText).not.toContain("Alex Morgan");
    expect(masked.maskedText).toContain("Amy Walker, MD");
  });

  it("masks known dobDates across formats without touching clinical test dates", () => {
    const sample = [
      "Filename: 19700412_Quest_Labs.pdf",
      "Printed 04/12/1970 and 1970-04-12 and April 12, 1970",
      "Collection Date: 2026-06-04",
    ].join("\n");

    const res = maskPhi(sample, { dobDates: ["1970-04-12"], autoDetectPatientNames: false });
    expect(res.maskedText).not.toContain("19700412");
    expect(res.maskedText).not.toContain("04/12/1970");
    expect(res.maskedText).not.toContain("1970-04-12");
    expect(res.maskedText).not.toContain("April 12, 1970");
    expect(res.maskedText).toContain("[DOB-1]");
    expect(res.maskedText).toContain("Collection Date: 2026-06-04");
  });

  it("masks Medicare MBI and strict-mode order/claim/Rx numbers while skipping bare years", () => {
    const sample = [
      "Medicare ID: 1EG4-TE5-MK72",
      "Order ID: 2234805497",
      "Specimen #: SP-884210",
      "Claim No: CLM991122",
      "Rx #1234567",
      "Invoice 2026",
    ].join("\n");

    const normal = maskPhi(sample, { strict: false });
    expect(normal.maskedText).not.toContain("1EG4-TE5-MK72");
    expect(normal.maskedText).toContain("[MEMBER-ID-1]");
    expect(normal.maskedText).toContain("Order ID: 2234805497");

    const strict = maskPhi(sample, { strict: true });
    expect(strict.maskedText).not.toContain("2234805497");
    expect(strict.maskedText).not.toContain("SP-884210");
    expect(strict.maskedText).not.toContain("CLM991122");
    expect(strict.maskedText).not.toContain("1234567");
    expect(strict.maskedText).toContain("[ORDER-");
    expect(strict.maskedText).toContain("Invoice 2026");
  });

  it("unmasks only PATIENT/SURNAME display tokens and keeps sensitive IDs redacted", () => {
    const map = new Map<string, string>([
      ["[PATIENT-1]", "Jordan Sample"],
      ["[SURNAME-1]", "Sample"],
      ["[SSN-1]", "123-45-6789"],
      ["[MRN-1]", "A987654"],
      ["[DOB-1]", "1970-04-12"],
      ["[PHONE-1]", "215-555-1234"],
      ["[EMAIL-1]", "pat@example.com"],
      ["[ADDR-1]", "123 Main Street"],
    ]);

    const reply = "For [PATIENT-1] ([SURNAME-1]): SSN [SSN-1], MRN [MRN-1], DOB [DOB-1], phone [PHONE-1], email [EMAIL-1], addr [ADDR-1].";
    const out = unmaskPhi(reply, map);
    expect(out).toBe("For Jordan Sample (Sample): SSN [SSN-1], MRN [MRN-1], DOB [DOB-1], phone [PHONE-1], email [EMAIL-1], addr [ADDR-1].");
  });
});
