# Meeting Recap

Record a meeting from a shared browser tab or screen, or paste a video link, and get a structured summary with decisions, action items and open questions.

![Node.js](https://img.shields.io/badge/Node.js-22.13%2B-339933?logo=nodedotjs&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Gemini](https://img.shields.io/badge/AI-Gemini-8E75B2?logo=googlegemini&logoColor=white)

## Contents

- [Features](#features)
- [Screenshots](#screenshots)
- [How it works](#how-it-works)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Security and privacy](#security-and-privacy)
- [Development](#development)

## Features

- **Meeting recording:** captures shared tab or screen audio, with your microphone optionally mixed in
- **Speaker-aware transcription** through AssemblyAI
- **Decisions with evidence:** each decision comes with a supporting quote, speaker and timestamp
- **Complete recap:** overview, summary, key points, action items and open questions
- **Video link summaries:** key takeaways from public videos
- **Review and export:** tick the decisions to keep, copy as text or download Markdown
- **Private accounts:** users see only their own recordings and summaries
- **Mock mode:** try the whole flow without any API keys

## Screenshots

### Sign in

![Meeting Recap sign-in page](<Screenshot%202026-12-06%20213027.png>)

### Record a meeting

![Meeting Recap recording interface](<Screenshot%202026-12-06%20213051.png>)

### Saved history

![Meeting Recap saved history](<Screenshot%202026-12-06%20213110.png>)

### Video link summary

![Video link summary](<Screenshot%202026-12-06%20214554.png>)

![Summary details](<Screenshot%202026-12-06%20214741.png>)

## How it works

```mermaid
flowchart LR
    A[Shared audio<br/>and microphone] -->|30-second chunks| B[Express server]
    B --> C[AssemblyAI<br/>transcription]
    C --> D[Gemini<br/>summary]
    L[Video link] --> B
    B -->|captions or transcript| D
    D --> E[(SQLite or<br/>PostgreSQL)]
```

For links, the app first tries YouTube captions. If there are none, it uses `yt-dlp` with AssemblyAI. When `yt-dlp` is not installed, YouTube links fall back to Gemini.

## Getting started

### Prerequisites

| Requirement | Purpose |
| --- | --- |
| Node.js 22.13+ | Runtime, including built-in SQLite |
| ffmpeg | Splitting long recordings and reading duration |
| yt-dlp (optional) | Links without YouTube captions, and non-YouTube links |
| [AssemblyAI key](https://www.assemblyai.com/) | Transcription |
| [Gemini key](https://aistudio.google.com/apikey) | Summaries |

### Installation

```bash
git clone https://github.com/dassoham292-tech/Meeting-recap.git
cd Meeting-recap
npm install
cp .env.example .env      # Windows: copy .env.example .env
```

Add your keys to `.env`, or set `MOCK_MODE=true` to use sample data:

```env
TRANSCRIPTION_API_KEY=your_assemblyai_key
GEMINI_API_KEY=your_gemini_key
SECRET_KEY=a_long_random_string
```

### Run

```bash
npm run dev
```

Open <http://localhost:3000>, create an account, and start recording or paste a link. When choosing what to share, tick **Share audio**.

### Production

```bash
npm run build
npm start
```

The `start` script uses Unix shell syntax. On Windows, run it from WSL or Git Bash.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `TRANSCRIPTION_API_KEY` | none | AssemblyAI key |
| `GEMINI_API_KEY` | none | Gemini key |
| `TRANSCRIPTION_PROVIDER` | `assemblyai` | `assemblyai` or `mock` |
| `LLM_PROVIDER` | `gemini` | `gemini` or `mock` |
| `MOCK_MODE` | `false` | Run without external services |
| `DATABASE_URL` | empty | PostgreSQL URL. Empty uses `./data/meeting_recap.db` |
| `SECRET_KEY` | random per start | Signs session tokens. Set it so restarts do not sign users out |
| `ALLOW_SIGNUP` | `true` | Allow new accounts |
| `ALLOWED_EMAILS` | empty | Comma-separated sign-up allowlist |
| `KEEP_AUDIO` | `false` | Keep audio after processing |
| `MAX_LOGIN_ATTEMPTS` | `5` | Failed sign-ins before lockout |
| `LOGIN_LOCKOUT_MINUTES` | `15` | Lockout duration |
| `MAX_CHUNK_MB` | `10` | Upload chunk limit |
| `MAX_RECORDING_MB` | `500` | Recording size limit |
| `MAX_RECORDING_HOURS` | `3` | Recording length limit |
| `MAX_LINK_MB` | `200` | Linked media size limit |
| `MAX_LINK_MINUTES` | `120` | Linked media length limit |
| `LINK_ALLOWED_DOMAINS` | empty | Restrict links to these domains |

The server listens on port `3000`.

### Database

SQLite works with no setup. For PostgreSQL, such as Neon, set `DATABASE_URL` to a pooled connection string with `?sslmode=require`. The schema in `migrations/` is applied on startup.

## API reference

All endpoints except health and authentication require a signed-in session.

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/health` | Health check |
| `GET` | `/api/auth/me` | Session and public configuration |
| `POST` | `/api/auth/signup` | Create an account |
| `POST` | `/api/auth/signin` | Sign in |
| `POST` | `/api/auth/signout` | Sign out |
| `GET`, `POST` | `/api/recordings` | List or start recordings |
| `GET` | `/api/recordings/active` | Current recording |
| `GET`, `DELETE` | `/api/recordings/:id` | Read or delete a recording |
| `POST` | `/api/recordings/:id/chunks` | Upload an audio chunk |
| `POST` | `/api/recordings/:id/complete` | Start processing |
| `POST` | `/api/recordings/:id/retry` | Retry a failed recording |
| `POST` | `/api/links/summarise` | Summarise a video link |
| `GET` | `/api/results` | List summaries |
| `GET`, `PATCH`, `DELETE` | `/api/results/:id` | Read, update or delete a summary |

## Security and privacy

- Passwords are hashed with salted `scrypt`; sessions use `HttpOnly` cookies.
- State-changing requests have CSRF checks, and failed sign-ins are rate limited.
- Video links are checked to block private and internal network addresses.
- Audio is deleted after successful processing unless `KEEP_AUDIO=true`. Leftover chunks are cleaned up after 24 hours.
- Recordings are sent to AssemblyAI and transcripts to Gemini.

> [!IMPORTANT]
> Get permission from everyone before recording a meeting.

> [!NOTE]
> AI output can be wrong. Quotes are requested from the model but not automatically matched against the transcript, so check important decisions.

## Development

```bash
npm test          # test suite
npm run lint      # type check
```

### Reset a password

There is no email reset. Use the terminal:

```bash
npm run manage -- set-password user@example.com
```

### Project structure

```text
Meeting-recap/
├── migrations/       # Database schema
├── server/           # API, auth, database, pipeline and AI providers
├── src/              # React frontend
├── tests/            # Test suite
├── server.ts         # Entry point
└── package.json
```
## License

Released under the [MIT License](LICENSE).

---

<p align="center">Developed by <a href="https://github.com/dassoham292-tech">Soham Das</a></p>
