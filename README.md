# Realtime Collab Board

Orbit is a local-first collaborative workspace. Sign in, create boards by project area, and invite a teammate with the board's random UUID. Authenticated members of the same board can use the Kanban view or a shared grid whiteboard.

The landing page, workspace, and board start in dark mode. Use the sun/moon control to switch themes; the preference is saved in this browser.

No external account, deployment, API key, or database is required for local development. The sprint review uses a transparent local text summary unless you explicitly configure an OpenAI key on the server.

## Run locally

Requirements: Node.js 20+ and npm.

In PowerShell, start the backend:

```powershell
cd server
npm install
npm run dev
```

In a second terminal, start the client:

```powershell
cd client
npm install
npm run dev
```

Open the local Vite URL (normally `http://localhost:5173`). Create an account with an email and a unique password of at least 8 characters, then create a board. Open another browser tab, register a second local account, and join the first account's board using its invite ID to try live collaboration.

Want to explore first? Choose **Try the whiteboard demo** on the landing page. The guest canvas works without an account, stays only in the current page session, and is not saved or shared. Sign up or log in when you want to create or join a persistent board. Logging in never creates an account; register first if you are new.

Without MongoDB, user accounts, board membership, and Yjs state are kept in server memory and are lost when the backend stops. Passwords are bcrypt-hashed; the API returns a signed 12-hour JWT. The browser keeps that token in session storage, and WebSocket clients authenticate with a first-message token before they can exchange board updates.

The whiteboard supports freehand pen and marker strokes, lines, arrows, rectangles, ellipses, and a selective eraser. Each mark is a separate Yjs item, so erasing targets only marks touched by the eraser; undo and redo track the current user's edits rather than reverting collaborators' work. The landing page includes example use cases and a large animated product preview; the motion respects the operating system's reduced-motion preference.

## Optional local persistence

If MongoDB is already running on your computer, copy `server/.env.example` to `server/.env` and uncomment `MONGODB_URI`. This stores account records, board metadata, and debounced Yjs snapshots in MongoDB. No MongoDB service or database account is provisioned by this project.

## Optional private-LAN collaboration

The backend binds to `127.0.0.1` by default. To let another device on your private network connect, use your computer's specific private IPv4 address (not `0.0.0.0` or a public IP):

1. Copy `server/.env.example` to `server/.env`.
2. Set `HOST` to that private IPv4 address, set `CLIENT_ORIGINS` to the matching Vite origin such as `http://192.168.1.20:5173`, and set `JWT_SECRET` to a locally generated random value.
3. Start Vite with that same host, for example `npm run dev -- --host 192.168.1.20`, then open that private address from the other device.

The server rejects public bind addresses and requires an explicit JWT secret for private-network binding. Only share board invite IDs with intended collaborators: possession of an ID lets a signed-in user join that board. An invite ID is a random identifier, not a password or an account credential. Keep this app on a trusted private network; it is not a hardened public production deployment.

## Optional AI sprint review

The sprint-review section works without an AI key and performs a simple local summary/highlight/action-item extraction. To enable provider-backed review, configure `OPENAI_API_KEY` in the backend environment. Only when a signed-in user submits review text will that text be sent to OpenAI; it is not saved by the app. Provider failures are reported rather than disguised as AI results. The optional provider may require an account and paid access, but local mode does not.

## How it works

- React renders the marketing page, workspace dashboard, collaborative Kanban and whiteboard views, and local/optional AI sprint review.
- Node.js/Express validates API requests. bcryptjs hashes passwords and JWT middleware protects private board APIs.
- WebSockets exchange binary Yjs updates only after the user authenticates and board membership is checked.
- Whiteboard marks use unique IDs in their own Yjs map; erasing and undo operate on those marks without replacing the shared document.
- MongoDB/Mongoose persistence is opt-in; memory mode is the default.
- Board totals include owned and shared boards, task counts, a breakdown chart, and project-domain counts.

## Key system highlights

- **Conflict-free real-time sync:** Yjs document updates travel over authenticated WebSockets to authorized board members. The client reconnects automatically; while offline, edits remain only in the current page's memory and can be lost on reload. Network latency varies, and multiplayer cursor awareness is not currently implemented.
- **Debounced MongoDB persistence:** When `MONGODB_URI` is configured, the server serializes Yjs document snapshots and saves them after updates. Memory mode remains the default.
- **Board assistant:** The assistant validates a limited set of commands, currently adding tasks and moving them between columns, then applies them to the shared Yjs document. It is deterministic and does not call an LLM; optional provider-backed AI is available only for sprint review.

## Checks

```powershell
cd server
npm run build
npm audit --omit=dev
npm test

cd ..\client
npm run build
npm run lint
```
