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

| Variable | Required | Notes |
| --- | --- | --- |
| `ONEMAP_API_EMAIL` | ✅ | OneMap account email (secret) |
| `ONEMAP_API_PASSWORD` | ✅ | OneMap account password (secret) |
| `ALLOWED_ORIGINS` | recommended | Comma-separated allowed frontend origins, e.g. `https://<user>.github.io`. Unset = allow all (dev only). |
| `RATE_LIMIT_MAX` | optional | Max `/api/*` requests per window per IP (default `60`). |
| `RATE_LIMIT_WINDOW_MS` | optional | Rate-limit window in ms (default `60000`). |
| `LTA_BUS_ARRIVAL_URL` | optional | e.g. `https://datamall2.mytransport.sg/ltaodataservice/v2/BusArrivalv2` |
| `LTA_ACCOUNT_KEY` | optional | LTA DataMall key (secret) |
| `LTA_ACCOUNT_KEY_HEADER` | optional | default `AccountKey` |

> ⚠️ Never put secrets in `render.yaml`, `index.html`, or any committed file — only in the Render dashboard.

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

## 7) Go-live checklist

Backend (Render):

- [ ] `ONEMAP_API_EMAIL` / `ONEMAP_API_PASSWORD` set in dashboard (not committed).
- [ ] `ALLOWED_ORIGINS` set to your GitHub Pages origin (e.g. `https://<user>.github.io`).
- [ ] `GET /health` returns `{ ok: true, env: { oneMapConfigured: true } }`.
- [ ] `GET /api/search?query=Bishan` returns results.
- [ ] `GET /api/route?startLat=..&startLng=..&endLat=..&endLng=..&mode=bus_first` returns a `route` with `steps`.
- [ ] (optional) `LTA_BUS_ARRIVAL_URL` + `LTA_ACCOUNT_KEY` set if you want `/api/arrival`.

Frontend (GitHub Pages):

- [ ] Repo variable `SGTRANSIT_API_BASE` = your Render URL (Settings → Secrets and variables → Actions → Variables).
- [ ] Push to `main`; the Pages workflow injects it into `index.html`.
- [ ] Open the Pages URL, plan a route, confirm the map + steps render.

Verification before release:

- [ ] `node server/test-route-parser.js` passes (15/15).
- [ ] `node -c server/server.js` (syntax OK).
- [ ] A real OneMap route renders end-to-end (map polylines + steps).

Rollback: Render keeps previous deploys — use **Rollback** in the dashboard; revert the `main` commit to roll back the frontend.
