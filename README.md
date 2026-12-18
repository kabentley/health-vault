# HealthVault Desktop & Web Explorer

A local, privacy-first **TypeScript + Electron + React** desktop and web application—plus the accompanying **Python ingestion pipeline & MCP server (`python/`)**—for exploring your personal `health.db` SQLite vault (labs, Apple Health vitals & workouts, ECGs, clinical timelines, medical PDFs, and printable doctor visit prep).

## Architecture

- **Desktop Shell (`electron/main.ts`):** Electron desktop window with native File menu (`Open health.db...`, `Show Database in Explorer`), sandboxed renderer (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`), and in-app PDF viewer windows.
- **Read-Only API Server (`server/`):** Zero-dependency Node `node:http` + `node:sqlite` (`DatabaseSync` with `{ readOnly: true }`) server bound strictly to `127.0.0.1` (ephemeral port in Electron, port `4321` in standalone web mode). Opening SQLite read-only ensures cloud-synced databases (e.g. Dropbox) never lock or create journal conflicts.
- **Frontend (`src/`):** React 19 + TypeScript + Vite + Recharts dashboard across 6 views:
  1. **Overview** — KPI summary, latest Apple Health vitals, recent flagged labs, and recent clinical documents.
  2. **Lab Trends** — Searchable biomarker list, abnormal-only filter, longitudinal Recharts plots with reference-range shading, and source links.
  3. **Vitals & Activity** — Dual-line Blood Pressure chart, all Apple Health daily metrics across `30D`/`90D`/`1Y`/`3Y`/`All` with automatic weekly/monthly downsampling, and filterable workout history.
  4. **Documents** — SQLite FTS5 full-text search across all indexed PDFs/documents, extracted transcripts, and inline original PDF viewing.
  5. **Timeline & ECGs** — Clinical events, Apple Watch ECG classifications, medications, and immunizations.
  6. **Doctor Prep** — Printable 1-page clinical brief (vitals snapshot, core longitudinal lab matrix, flagged labs, procedures, ECG summary, meds/vaccines, editable local questions) with **Print / Save PDF** and **Copy as Markdown**.
- **Python Ingestion & MCP Toolkit (`python/`):** Sanitized scripts for initializing `health.db`, ingesting Dropbox medical PDFs, Apple Health `export.zip` (vitals, workouts, ECGs, FHIR clinical records), Quest reports, deduplicating biomarkers, and serving a read-only MCP server for AI chat. See [python/README.md](python/README.md).

## Setup & Running

```powershell
# 1. Install dependencies
npm.cmd install

# Note on Windows with npm 11+: if Electron's binary wasn't downloaded during install:
# npm.cmd install-scripts approve electron

# 2. Type-check and build client + server + Electron main
npm.cmd run build

# 3. Launch Electron desktop app
npm.cmd run electron

# Or run standalone web server (http://127.0.0.1:4321)
npm.cmd start
```

## Database Location

By default, the app looks for:

```text
%USERPROFILE%\Dropbox\Medical\HealthVault\health.db
```

You can override this via the `HEALTH_VAULT_DB` environment variable, or inside the Electron app via **File → Open health.db...**.
