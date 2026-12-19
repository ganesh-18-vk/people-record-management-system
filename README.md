# People Record Management System

A browser-based records application for managing people records and their supporting documents. It runs locally on Windows with Python (no Docker required) or via Docker Compose with PostgreSQL.

## Included features

- First-run browser setup page (`/setup`) to create the initial administrator account
- Login-protected dashboard with CSRF protection
- Admin user management page (`/users`) to add staff accounts, activate/deactivate users, and delete any account (including your own)
- Add, view, edit and delete person records
- Name, phone, optional Aadhaar, date of birth, address and notes
- Multiple PDF/JPG/PNG document uploads per person
- Private document preview, download and delete (login required)
- Search by name, phone or Aadhaar last four digits
- CSV export (formula-injection safe) that opens in Microsoft Excel
- Aadhaar encrypted using Fernet; masked by default with a Show/Hide toggle on the detail page, and only the last 4 digits shown in the table and CSV export
- SQLite + local `uploads/` folder out of the box (or PostgreSQL via Docker Compose)

## Run on Windows (without Docker)

### Quick start
1. Double-click **`start.bat`** (or run `.\.venv\Scripts\python.exe app.py` in PowerShell).
2. Open **http://localhost:8000** in your browser.
3. On the first visit, create your administrator account on the setup screen (password must be at least 6 characters).

To allow other computers on the same **trusted private office network** to access it, double-click **`start_lan.bat`**, run `ipconfig` to find this PC's IPv4 address (e.g. `192.168.1.25`), and open `http://192.168.1.25:8000` on the other PC. Allow access only on **Private networks** if Windows Firewall prompts.

### Data & backup (local mode)
- Database: `instance\people_records.db`
- Uploaded documents: `uploads\`
- Secrets: `.env` (contains `SECRET_KEY` and `FERNET_KEY`)

Back up all three together and store backups securely. **If `FERNET_KEY` is lost or changed, stored Aadhaar numbers cannot be decrypted.**

## Run with Docker Compose (PostgreSQL)

1. Copy `.env.example` to `.env` and fill in `DB_PASSWORD`, `SECRET_KEY`, and `FERNET_KEY`.
2. Start: `docker compose up -d --build`
3. Open `http://localhost:8000` and complete the initial admin setup (or run `docker compose exec web flask --app app create-user`).

Stop without deleting data: `docker compose down` (do **not** use `docker compose down -v` unless you want to delete all data).

## Important security notes

This is a starter application, not a certified production system. Before storing real identity documents:
1. Obtain appropriate consent and collect only information genuinely required.
2. Keep it on a trusted, access-controlled office network. Do not expose port 8000 to the public internet.
3. Use strong unique passwords, restrict Windows access to the server PC, and keep Windows/firewall updated.
4. Keep `.env` private and never commit it to source control.
5. For remote/internet access, use HTTPS behind a properly configured reverse proxy/VPN and complete a security review.
