# Mail.tm Mailbox Share

A standalone Node.js web application to connect your `mail.tm` accounts and generate revocable, optionally expiring share access tokens so others can read incoming emails without seeing your `mail.tm` password or Bearer JWT.

## Features
- **Password-protected Admin Panel (`/admin`)**: Username + password login (configured via `ADMIN_USERNAME` / `ADMIN_PASSWORD` in `.env`, or first-time setup in the browser).
- **Connect `mail.tm` accounts**:
  - Log in with an existing `mail.tm` email + password (auto-refreshes expired JWTs).
  - Create a brand-new `mail.tm` account using live active domains.
  - Attach an existing `mail.tm` Bearer JWT token.
- **Share Access Tokens**:
  - Generate unique `mtm_...` tokens and shareable links (`/s/<token>`).
  - Configure optional labels, expiration (`1h`, `24h`, `7d`, `30d`, or never), and max opens.
  - Revoke, restore, or delete share tokens at any time.
- **Read-only Shared Inbox (`/s/<token>` & `/`)**:
  - Auto-detects verification/OTP codes with one-click copy.
  - Renders HTML emails inside a strict sandboxed `<iframe sandbox="">` plus a Plain Text toggle.
  - Auto-refresh every 10 seconds.
- **Encrypted Storage**: Stored `mail.tm` passwords, JWTs, and share tokens are encrypted at rest with AES-256-GCM in `data/store.json`.

## Quick Start

```bash
npm install
npm start
```

Then open:
- Admin Panel: `http://localhost:3000/admin`
- Token Portal: `http://localhost:3000/`

## Configuration (Optional)
Copy `.env.example` to `.env` to customize `PORT`, `ADMIN_PASSWORD`, `APP_SECRET`, or `DATA_DIR`.

## Tests

```bash
npm test
```
