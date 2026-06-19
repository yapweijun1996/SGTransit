# SGTransit Backend (Node.js) - Proxy API

该目录提供 MVP 所需的最小后端代理服务，用于：

- OneMap 地址搜索
- OneMap 公交优先路线
- 可选：LTA 到站信息（如配置了 Datamall 接口）

## 为什么要后端代理

OneMap 的受保护 API 需要 token。出于安全原因，邮箱和密码不应放在前端。
后端负责：

- 登录/取 token
- token 自动缓存与刷新（72 小时机制）
- 统一返回前端友好的 JSON

## 快速启动（本地）

```bash
cd server
node server.js
```

默认监听 `8787`。

前端默认会在本地自动使用 `http://localhost:8787`；
部署到 GitHub Pages 后可通过 `?api=https://YOUR-BACKEND-URL` 指定。

## 环境变量

- `PORT`（可选，默认 `8787`）
- `ONEMAP_BASE_URL`（默认 `https://www.onemap.gov.sg`）
- `ONEMAP_API_EMAIL`（必填）
- `ONEMAP_API_PASSWORD`（必填）
- `LTA_BUS_ARRIVAL_URL`（可选，示例：`https://datamall2.mytransport.sg/ltaodataservice/v2/BusArrivalv2`）
- `LTA_ACCOUNT_KEY`（可选）
- `LTA_ACCOUNT_KEY_HEADER`（可选，默认 `AccountKey`）

## 接口

- `GET /api/search?query=...`
- `GET /api/route?startLat=...&startLng=...&endLat=...&endLng=...&mode=bus_first`
- `GET /api/arrival?stopCode=...`（可选）
- `GET /health`
