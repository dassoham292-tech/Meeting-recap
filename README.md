# Meeting Recap

Record shared browser tab or screen audio, get a clear summary with verified final decisions, or summarise public videos from a link. Each user has a private account and sees only their own recordings and summaries.

## Screenshots

### Sign in

![Meeting Recap sign-in page](<Screenshot%202026-12-06%20213027.png>)

### Record a meeting

![Meeting Recap recording interface](<Screenshot%202026-12-06%20213051.png>)

### Saved history

![Meeting Recap saved history](<Screenshot%202026-12-06%20213110.png>)

### Video link summary

![Meeting Recap summary and key points](<Screenshot%202026-12-06%20214554.png>)

## Local setup

1. Install **Node.js 22+** and **ffmpeg** (used for splitting long recordings and probing duration).
2. Optional for non-YouTube video links: install **yt-dlp** so audio can be downloaded when captions are unavailable.
3. Install dependencies:
   ```bash
   npm install
   ```
4. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
5. To test the entire flow immediately without external API keys, set `MOCK_MODE=true` in `.env`.
6. For real transcription and summaries, fill in `TRANSCRIPTION_API_KEY` (AssemblyAI) and `GEMINI_API_KEY` (Gemini) in `.env`.
7. Database:
   - **Quick local start**: leave `DATABASE_URL` empty to use the built-in local SQLite file (`./data/meeting_recap.db`).
   - **Neon / PostgreSQL**: paste your pooled PostgreSQL connection string (with `?sslmode=require`) into `DATABASE_URL`. Tables in `migrations/001_init.sql` are applied automatically on startup, and any later migration SQL files will be applied in filename order.
8. Start the app:
   ```bash
   npm run dev
   ```
9. Open `http://localhost:3000`, create an account, and start recording or summarising links.

## Resetting a user password

There is no email password reset yet. To set a new password for an existing account from the terminal:

```bash
npm run manage -- set-password user@example.com
```

## Running the test suite

```bash
npm test
```
