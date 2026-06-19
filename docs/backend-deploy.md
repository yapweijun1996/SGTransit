# SGTransit Backend Deployment Guide

This guide deploys `server/server.js` as a standalone service (Render recommended).

## Current architecture

- Frontend: GitHub Pages (static)
- Backend: Render web service (Node.js), serving:
  - `/api/search`
  - `/api/route`
  - `/api/arrival`
  - `/health`

## 1) Create Render service (first time)

1. Push your repository with these files:
   - `render.yaml`
   - `server/Dockerfile`
   - `server/server.js`
   - `server/package.json`
2. Open Render dashboard → `New +` → `Blueprint` (or `Web Service`).
3. Choose this repository and branch `main`.
4. Ensure service points to `server/Dockerfile`.
5. Confirm auto deploy is enabled (`autoDeploy: true` in `render.yaml`).

## 2) Configure secrets in Render

Set environment variables in Render:

- `ONEMAP_API_EMAIL`
- `ONEMAP_API_PASSWORD`
- `LTA_BUS_ARRIVAL_URL` (optional)
- `LTA_ACCOUNT_KEY` (optional)
- `LTA_ACCOUNT_KEY_HEADER` (optional, default `AccountKey`)

## 3) Link frontend to backend

Open your GitHub Pages URL with

```
https://<your-pages-domain>?api=https://<your-render-service>.onrender.com
```

If you want to avoid `?api=...` every time, set the default backend base directly in `index.html` (section `defaultApiBase`) after deployment.

### Recommended production setting: GitHub repo variable

You can set a repository variable so GitHub Pages deployment automatically injects it into `index.html` during CI:

1. In GitHub repo, go to **Settings → Secrets and variables → Actions → Variables**.
2. Add variable:
   - **Name**: `SGTRANSIT_API_BASE`
   - **Value**: `https://<your-render-service>.onrender.com`
3. Push to `main` again.

Behavior:

- If set, GitHub Actions replaces `window.__SGTRANSIT_API_BASE__` with this value.
- If not set, deployment keeps empty default and frontend will continue to use local host fallback or `?api=` override.

## 4) Health check

Validate service:

- `GET https://<your-render-service>.onrender.com/health`

Expected:

```json
{ "ok": true, "time": "...", "env": { ... } }
```

## 5) GitHub Pages + backend auto updates

- Push to `main` triggers existing frontend deployment workflow.
- Render Blueprint auto deploy triggers backend redeploy from same push (same branch).

## 6) Local development fallback

Backend local:

```bash
cd server
ONEMAP_API_EMAIL=you@example.com \
ONEMAP_API_PASSWORD=secret \
node server.js
```

Frontend local can use:

- `index.html` with query `?api=http://localhost:8787`
