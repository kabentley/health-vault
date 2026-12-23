export interface PhiMaskOptions {
  strict?: boolean;
}

export interface PhiMaskResult {
  maskedText: string;
  redactionCount: number;
  tokenTypes: Record<string, number>;
  map: Map<string, string>;
}

/**
 * Deterministic local PHI/PII masker applied before sending medical record text to AI APIs.
 * Masks SSNs, EINs, labeled MRN/Member/Policy/Subscriber/Patient/Group IDs, account numbers,
 * labeled dates of birth, and (in strict mode) phone/fax numbers, emails, and street addresses.
 * Unlabeled clinical dates (e.g., lab test dates, visit dates) and numeric lab values stay intact.
 */
export function maskPhi(input: string, options: PhiMaskOptions = {}): PhiMaskResult {
  const strict = Boolean(options.strict);
  const reverseMap = new Map<string, string>();
  const forwardMap = new Map<string, string>();
  const counters: Record<string, number> = {};
  const tokenTypes: Record<string, number> = {};
  let redactionCount = 0;

  function tokenFor(type: string, raw: string): string {
    const normalized = raw.trim();
    const existing = reverseMap.get(normalized);
    if (existing) return existing;
    counters[type] = (counters[type] ?? 0) + 1;
    const token = `[${type}-${counters[type]}]`;
    reverseMap.set(normalized, token);
    forwardMap.set(token, normalized);
    tokenTypes[type] = (tokenTypes[type] ?? 0) + 1;
    redactionCount += 1;
    return token;
  }

  let text = input;

  // 1. Standard hyphenated SSNs
  text = text.replace(/\b(\d{3}-\d{2}-\d{4})\b/g, (match) => tokenFor("SSN", match));

  // 2. Labeled 9-digit SSNs without hyphens
  text = text.replace(
    /(\b(?:SSN|Social\s+Security(?:\s+No\.?|\s+Number|\s+#)?)\s*[:#-]?\s*)(\d{3}[\s-]?\d{2}[\s-]?\d{4})\b/gi,
    (_m, prefix: string, digits: string) => `${prefix}${tokenFor("SSN", digits)}`
  );

  // 3. EINs
  text = text.replace(/\b(\d{2}-\d{7})\b/g, (match) => tokenFor("EIN", match));

  // 4. Labeled Medical Record / Patient / Member / Policy / Subscriber / Group IDs
  text = text.replace(
    /(\b(?:MRN|Medical\s+Record(?:\s+(?:No\.?|Number|ID|#))?|Patient\s+ID)\s*[:#-]?\s*)([A-Z0-9*Xx-]{4,24})\b/gi,
    (fullMatch, prefix: string, id: string) => {
      if (!/\d/.test(id)) return fullMatch;
      return `${prefix}${tokenFor("MRN", id)}`;
    }
  );

  text = text.replace(
    /(\b(?:Member\s+ID|Policy(?:\s+(?:No\.?|Number|#))?|Subscriber\s+ID|Group(?:\s+(?:No\.?|Number|#))?|Health\s+Plan\s+ID)\s*[:#-]?\s*)([A-Z0-9*Xx-]{4,24})\b/gi,
    (fullMatch, prefix: string, id: string) => {
      if (!/\d/.test(id)) return fullMatch;
      return `${prefix}${tokenFor("MEMBER-ID", id)}`;
    }
  );

  // 5. Labeled Dates of Birth only (never mask clinical test/visit dates)
  text = text.replace(
    /(\b(?:DOB|Date\s+of\s+Birth|Birth\s+Date)\s*[:#-]?\s*)(\d{1,2}\/\d{1,2}\/\d{2,4}|\d{4}-\d{2}-\d{2}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2},?\s+\d{4})\b/gi,
    (_m, prefix: string, dateVal: string) => `${prefix}${tokenFor("DOB", dateVal)}`
  );

  // 6. Labeled Account / Routing numbers
  text = text.replace(
    /(\b(?:Account(?:\s+(?:No\.?|Number|ID))?|Acct(?:\.|#)?|Routing(?:\s+Number)?)\s*[:#-]?\s*)([A-Z0-9*Xx-]{5,20})\b/gi,
    (fullMatch, prefix: string, acct: string) => {
      if (!/\d/.test(acct)) return fullMatch;
      return `${prefix}${tokenFor("ACCT", acct)}`;
    }
  );

  if (strict) {
    // 7. Email addresses
    text = text.replace(
      /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      (match) => tokenFor("EMAIL", match)
    );

    // 8. Phone / fax numbers
    text = text.replace(
      /(?:\+?1[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/g,
      (match) => tokenFor("PHONE", match)
    );

    // 9. Street addresses
    text = text.replace(
      /\b\d{1,5}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,3}\s+(?:St(?:reet)?|Ave(?:nue)?|Rd|Road|Dr(?:ive)?|Ln|Lane|Blvd|Boulevard|Way|Ct|Court|Pl|Place|Cir(?:cle)?|Ter(?:race)?|Pkwy|Parkway)\b\.?/gi,
      (match) => tokenFor("ADDR", match)
    );
  }

  return {
    maskedText: text,
    redactionCount,
    tokenTypes,
    map: forwardMap,
  };
}
