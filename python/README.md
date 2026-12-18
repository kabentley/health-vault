# HealthVault Python Ingestion Pipeline & MCP Server

Local, Dropbox-safe SQLite (`journal_mode=DELETE`) ingestion scripts and a read-only MCP server for indexing personal medical PDFs, Apple Health `export.zip` (vitals, workouts, ECGs, and FHIR clinical records), and Quest Diagnostics reports.

## Setup

1. Copy `config.example.json` to `config.json` and update your local folder paths, `default_person`, and optional `dob_exclude_dates` (prevents scanner auto-naming from treating your date of birth as a document date).
2. Create the local Python virtual environment (outside Dropbox) and initialize `health.db`:

```powershell
powershell -ExecutionPolicy Bypass -File .\setup.ps1
```

3. Run the full idempotent sync pipeline:

```powershell
powershell -ExecutionPolicy Bypass -File .\sync_all.ps1
```

## MCP Server Registration

Add `mcp_server.py` to your MCP client config (using your local venv Python):

```json
{
  "mcpServers": {
    "health-vault": {
      "command": "%LOCALAPPDATA%\HealthVault\venv\Scripts\python.exe",
      "args": ["C:\path\to\HealthVault\mcp_server.py"],
      "env": {
        "HEALTH_VAULT_DB": "C:\path\to\HealthVault\health.db"
      }
    }
  }
}
```
