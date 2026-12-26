import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeVault, createEncryptedVault, withWriteDb } from "../server/db";
import {
  buildFtsPrefixExpr,
  damerauLevenshteinBounded,
  tokenizeQuery,
} from "../server/fuzzySearch";
import { handleApiRequest } from "../server/routes";
import { fuzzyMatchFields, parseHighlightParts } from "../src/utils/fuzzySearch";

const tempDirs: string[] = [];

afterEach(() => {
  closeVault();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function invokeGet(urlPath: string): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter() as IncomingMessage & EventEmitter;
    req.method = "GET";
    req.url = urlPath;
    req.headers = {};

    let statusCode = 200;
    const chunks: Buffer[] = [];
    const res = {
      writableEnded: false,
      get statusCode() {
        return statusCode;
      },
      set statusCode(val: number) {
        statusCode = val;
      },
      setHeader() {},
      writeHead(code: number) {
        statusCode = code;
        return this;
      },
      write(chunk: string | Buffer) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      },
      end(chunk?: string | Buffer) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        (this as { writableEnded: boolean }).writableEnded = true;
        try {
          resolve({
            status: statusCode,
            json: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          });
        } catch (err) {
          reject(err);
        }
        return this;
      },
    } as unknown as ServerResponse;

    const handled = handleApiRequest(req, res, new URL(urlPath, "http://127.0.0.1:0"));
    if (!handled) reject(new Error(`Unhandled route: ${urlPath}`));
  });
}

describe("fuzzySearch", () => {
  it("computes bounded Damerau-Levenshtein distances with transpositions and early exit", () => {
    expect(damerauLevenshteinBounded("serach", "search", 2)).toBe(1);
    expect(damerauLevenshteinBounded("colnoscopy", "colonoscopy", 2)).toBe(1);
    expect(damerauLevenshteinBounded("abc", "xyz", 1)).toBe(2);
    expect(damerauLevenshteinBounded("cat", "catalog", 2)).toBe(3);
  });

  it("builds FTS5 prefix expressions safely", () => {
    expect(buildFtsPrefixExpr(tokenizeQuery("Quest Lipid! lipid"))).toBe('"quest"* "lipid"*');
  });

  it("matches incremental prefixes, typos, transpositions, and multi-word queries on client", () => {
    const fields = ["Paoli Family Medicine", "Colonoscopy Procedure", "LDL Cholesterol panel"];
    expect(fuzzyMatchFields("col", fields)).toBe(true);
    expect(fuzzyMatchFields("cholestrol", fields)).toBe(true);
    expect(fuzzyMatchFields("paoil", fields)).toBe(true);
    expect(fuzzyMatchFields("paol colnoscopy", fields)).toBe(true);
    expect(fuzzyMatchFields("hematology", fields)).toBe(false);
  });

  it("parses [[highlight]] snippet markers cleanly", () => {
    expect(parseHighlightParts("...result [[colonoscopy]] normal...")).toEqual([
      { text: "...result ", highlight: false },
      { text: "colonoscopy", highlight: true },
      { text: " normal...", highlight: false },
    ]);
  });

  it("serves incremental prefix, typo-tolerant fuzzy, and substring matches from GET /api/documents", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hv-fuzzy-"));
    tempDirs.push(tmp);
    createEncryptedVault(path.join(tmp, "health-vault.db"), "fuzzy-secret");

    withWriteDb((db) => {
      const stmt = db.prepare(
        `INSERT INTO documents (
          sha256, source_path, source_origin, filename, file_ext, file_size,
          category, doc_type, doc_date, provider, facility, title,
          extracted_text, summary, ingested_at
        ) VALUES (?, '', 'vault_import', ?, ?, 100, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01')`
      );
      stmt.run(
        "h1",
        "colonoscopy_2025.pdf",
        ".pdf",
        "clinical",
        "procedure",
        "2025-12-08",
        "Alex Sample, MD",
        "Paoli Hospital",
        "Colonoscopy Procedure Report",
        "Colonoscopy completed smoothly; small benign polyp removed.",
        "Screening colonoscopy report."
      );
      stmt.run(
        "h2",
        "quest_lipid.pdf",
        ".pdf",
        "clinical",
        "lab",
        "2026-06-04",
        "Jane Sample, DO",
        "Quest Diagnostics",
        "Cardiometabolic Lipid Panel",
        "Total Cholesterol 178 mg/dL, LDL Cholesterol 98 mg/dL.",
        "Annual lipid panel."
      );
      stmt.run(
        "h3",
        "spinexray.7z",
        ".7z",
        "imaging",
        "imaging",
        "2012-05-01",
        null,
        null,
        "Spine Study Archive",
        "Digital archive containing cervical series.",
        "Spine archive."
      );
    });

    const getTitles = (json: Record<string, unknown>) =>
      (json.rows as Array<{ title: string }>).map((r) => r.title);

    // Incremental prefix matches: "col" -> Colonoscopy, "chol" -> Cholesterol
    const prefixRes = await invokeGet("/api/documents?q=col");
    expect(prefixRes.status).toBe(200);
    expect(getTitles(prefixRes.json)).toContain("Colonoscopy Procedure Report");

    const cholPrefix = await invokeGet("/api/documents?q=chol");
    expect(cholPrefix.status).toBe(200);
    expect(getTitles(cholPrefix.json)).toContain("Cardiometabolic Lipid Panel");

    // Typo-tolerant fuzzy match
    const typo1 = await invokeGet("/api/documents?q=colnoscopy");
    expect(getTitles(typo1.json)).toEqual(["Colonoscopy Procedure Report"]);
    expect(String((typo1.json.rows as Array<{ match_snippet: string }>)[0].match_snippet)).toContain("[[");

    const typo2 = await invokeGet("/api/documents?q=cholestrol");
    expect(getTitles(typo2.json)).toEqual(["Cardiometabolic Lipid Panel"]);

    const typo3 = await invokeGet("/api/documents?q=paoil");
    expect(getTitles(typo3.json)).toEqual(["Colonoscopy Procedure Report"]);

    // Mid-word substring match in filename
    const subRes = await invokeGet("/api/documents?q=xray");
    expect(getTitles(subRes.json)).toEqual(["Spine Study Archive"]);
  });
});
