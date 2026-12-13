# SecureCodeHub+ security and reliability fixes

## Critical security fixes

1. **Authentication on every protected route.** Login now returns a signed token (JWT, 2 hours). A new `requireAuth` middleware checks the token on scan, repository, GitHub, admin and delete-account routes. The account is re-read from the database on each request, so deleted accounts lose access at once.
2. **No user IDs from the client.** The server takes the user from the token. Routes no longer trust `userId` in the body, query or URL.
3. **Ownership checks.** Repositories, scans, scan history, file contents and account deletion check that the record belongs to the signed-in user. Admins can see any scan history and delete any account.
4. **No self-assigned admin.** Registration ignores any `role` field. Every new account is a normal user.
5. **Admin-only admin routes.** `/api/admin/*` requires the admin role.
6. **Gemini key kept out of URLs.** The key is sent in the `x-goog-api-key` header, so it cannot appear in logs or the address bar. The model is set by `GEMINI_MODEL`.
7. **Removed fabricated findings.** The rule-based fallback that reported invented vulnerabilities (for example a fake OpenAI key) has been deleted. When no analysis can run, the scan returns a clear notice and no findings, and the scan page shows that notice.
8. **Rate limiting.** Login and registration allow 20 attempts per 15 minutes per IP. Starting scans allows 20 per 15 minutes per user.
9. **Input validation.** Registration checks name length, email format and password length (8–128 characters). Login and registration reject non-string input, which blocks NoSQL operator injection such as `{"$ne": null}`. Passwords are hashed with bcrypt cost 12. Login takes the same time whether or not the email exists.
10. **Safer errors and limits.** Unknown routes return 404. JSON bodies are limited to 100 KB. The `X-Powered-By` header is off. File paths containing `..` are rejected.
11. **Startup guards.** The server refuses to start without a `JWT_SECRET` of at least 32 characters. If MongoDB is unreachable, the server stops unless `ALLOW_MEMORY_DB=true` is set. Previously it silently switched to a temporary database and lost data.

## Frontend changes

- A shared API client (`src/lib/api.js`) attaches the token to every request and sends the user to the login page on a 401 response.
- The token and user are stored together. Both are cleared on logout.
- `userId` is no longer sent in URLs or bodies for authorisation. File names in the file-viewer URL are encoded.

## Still open (recommended next steps)

- Store the GitHub access token encrypted at rest (currently stored in plain text in MongoDB).
- Move the token from `localStorage` to an httpOnly cookie, to reduce the damage from any future XSS.
- Add HTTP security headers with `helmet`.
- Add automated tests for the auth rules (for example with Jest and mongodb-memory-server).
- Restrict CORS methods and headers explicitly.
- The `GITHUB_TOKEN` fallback in the scanner uses one server-wide token for everyone. Keep it for local testing only.

## Setup after this update

1. In `backend/.env`, add `JWT_SECRET` (at least 32 characters). The existing `.env` is not changed by this update.
2. Existing accounts keep working, but users must sign in again once because old sessions have no token.
3. To make an admin, change the `role` field of that user to `admin` in the database. Registration cannot do it.
