# Instagram Reels Bulk Publisher (local, two Creator accounts)

A local React + Express application that queues each uploaded MP4 once for each of two Instagram Creator accounts, using the same caption. It uses Instagram's official API; it does not automate the Instagram website or bypass platform limits.

## Important constraints

- Both Instagram accounts must be Creator/Business professional accounts and must be eligible for publishing through the Meta API.
- This project uses **Instagram API with Instagram Login**. Create a Meta app and add the Instagram product / Instagram API with Instagram Login. Grant `instagram_business_basic` and `instagram_business_content_publish`.
- Meta's UI, permissions, review requirements, supported API versions and publishing limits can change. Follow the current Meta setup screens and use the API version shown in Meta's current docs/dashboard. Do not assume app review is unnecessary for every account/setup.
- Instagram fetches each video from a publicly reachable URL. This project serves local files and uses a Cloudflare Quick Tunnel for testing. The URL is temporary and changes when the tunnel restarts.
- Keep the laptop awake, connected to the internet, and keep both the Node server and tunnel running.
- Five minutes is a requested minimum spacing between *video batches*. The app checks the publishing quota before publishing each account. If quota is exhausted or Meta rejects a request, it pauses the queue rather than bypassing limits.
- The app does not download Reels from Instagram. Only upload videos you own or are authorized to republish.
- Do not expose `.env`, tokens, or the admin key. Never share your tunnel URL.

## Requirements

- Windows 10/11
- Node.js 20+ (LTS)
- Cloudflared (`cloudflared.exe`)
- Two Instagram Creator accounts

## 1. Install

Open PowerShell in this project folder:

```powershell
cd server
npm install
Copy-Item .env.example .env
```

Edit `server/.env` and fill:
- `IG_API_VERSION`: the project defaults to `v27.0`, which appears in the current publishing documentation examples; confirm the version is still supported by your app before running.
- `ACCOUNT_1_IG_ID`, `ACCOUNT_1_TOKEN`
- `ACCOUNT_2_IG_ID`, `ACCOUNT_2_TOKEN`
- `ADMIN_KEY`: a long random secret used by the local dashboard.

For Instagram Login, use the Instagram professional account ID and its Instagram User access token for each account. Tokens must include the required publishing/basic permissions and remain valid. Do not put Facebook Page IDs here.

## 2. Meta app setup

1. Go to https://developers.facebook.com/ and create a Meta developer app.
2. Add the Instagram API with Instagram Login product (the product label may vary in Meta's UI).
3. Configure the Instagram Login OAuth redirect URI exactly as required by the Meta app setup. This sample project does not implement the OAuth callback screen: obtain an Instagram User access token for each account using Meta's supported developer/testing flow, then enter each token and matching Instagram professional account ID in `.env`. Do not paste tokens into the frontend or commit `.env`.
4. Add the required permissions: `instagram_business_basic` and `instagram_business_content_publish`.
5. Add your two Creator accounts as app roles/testers if the app is in development mode, and accept any invitations. If Meta requires app review or business verification for your chosen access level, complete that process.
6. Use Meta's current API documentation to identify the current Graph API version and token generation route. The app uses `graph.instagram.com`.

Meta's Instagram Login API docs: https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-instagram-login
Meta's publishing docs: https://developers.facebook.com/documentation/instagram-platform/content-publishing

## 3. Start the server

```powershell
cd server
npm run start
```

It listens on `http://localhost:8787`.

## 4. Start the public media tunnel

In a **second** PowerShell window:

```powershell
cloudflared tunnel --url http://localhost:8787
```

Copy the generated `https://....trycloudflare.com` URL into `PUBLIC_BASE_URL` in `.env`, without a trailing slash. Restart the Node server after changing `.env`.

A Quick Tunnel is temporary and intended for development/testing. Anyone who has the URL can fetch files under `/media`; do not put sensitive files in the uploads folder.

## 5. Open dashboard

Open `client/index.html` directly in your browser, or use a simple local static server. Recommended:

```powershell
cd client
npm install
npm run dev
```

Open the Vite URL printed in the terminal. In the dashboard settings, enter the same `ADMIN_KEY` as in `.env`.

## 6. Use

1. Upload the 20 MP4 files.
2. Enter the fixed caption once.
3. Click **Save queue**.
4. Click **Start queue**.
5. Keep the server and Cloudflare tunnel running.
6. Monitor each account's status. If a video fails for one account, use Retry failed; do not manually republish a successful account's copy.

The queue processes one video on both accounts, then waits five minutes before the next video. A single account's API failure is recorded independently; the queue pauses on quota/rate-limit errors. After all 20 video batches have been attempted, the queue stops.

## Troubleshooting

- `OAuthException` / permission error: verify account token, account ID, app product, permissions and tester role.
- `Media download has failed`: verify the public tunnel URL works in a private browser window and that the URL ends in the exact uploaded filename.
- `ERROR` container status: re-encode to MP4 H.264 + AAC, vertical 9:16, supported duration/file size.
- Tunnel URL changed: update `PUBLIC_BASE_URL`, restart server, then retry failed uploads.
- Laptop sleeps: queue pauses because server/tunnel stop responding.
