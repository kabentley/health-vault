import { describe, expect, it } from "vitest";
import { maskPhi } from "../server/phiMasker";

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
});
