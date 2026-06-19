# SGTransit MVP 契约（最小可执行版本）

本文档用于让前端与后端代理服务按统一格式协作，先做一个可用的 MVP，不追求完整路径规划。

## 目标与范围（MVP）

- 输入出发地与目的地（文本）
- 将文本解析为坐标
- 先执行公交优先路径规划，再回退到综合公共交通（bus/rail/transit）
- 输出给用户可读的路线解释（总耗时、步行距离、上车点、下车点）
- 返回错误处理与 fallback（无路、无结果、token 失效、限流）

## 架构（最小）

- 前端：静态网页（已部署 GitHub Pages）
- 后端代理：Node.js（不在 Pages 上运行）
  - 统一管理 OneMap token（每 3 天更新）
  - 负责请求 OneMap API
  - 仅返回前端需要的数据

## 统一 API 约定（后端对外）

后端默认监听 `0.0.0.0:8787`，基础路径前缀为 `/api`

### 1) 地址解析

#### `GET /api/search`

| 参数 | 必填 | 类型 | 说明 |
| --- | --- | --- | --- |
| `query` | 是 | string | 地址或地标文本（如 "Aperia Mall"） |

#### 响应示例（成功）

```json
{
  "query": "Aperia Mall",
  "results": [
    {
      "label": "APERIA MALL SINGAPORE",
      "address": "Aperia Mall, Singapore",
      "latitude": 1.307435,
      "longitude": 103.854714
    }
  ]
}
```

#### 失败

```json
{
  "error": "No search result",
  "details": "..."
}
```

### 2) 公交优先路线

#### `GET /api/route`

| 参数 | 必填 | 类型 | 说明 |
| --- | --- | --- | --- |
| `startLat` | 是 | number | 起点纬度 |
| `startLng` | 是 | number | 起点经度 |
| `endLat` | 是 | number | 终点纬度 |
| `endLng` | 是 | number | 终点经度 |
| `mode` | 否 | string | `bus_first`（默认）, `bus`, `transit`, `rail` |
| `date` | 否 | string | `MM-DD-YYYY`，默认本地日期 |
| `time` | 否 | string | `HH:MM:SS`，默认当前时间 |
| `maxWalkDistance` | 否 | number | 默认 `1000`（米） |
| `maxItineraries` | 否 | number | 默认 `3` |

#### 响应示例（成功）

```json
{
  "modeTried": ["bus", "transit"],
  "route": {
    "mode": "bus",
    "totalTimeSeconds": 1380,
    "walkingDistanceMeters": 612,
    "routeDistanceMeters": 9200,
    "boardAt": "Avenue 1 MRT/Bus Stop",
    "alightAt": "City Hall MRT",
    "summary": "Bus-first candidate chosen (shorter walk distance).",
    "explanation": "Walk to bus stop, take bus 138, walk to destination.",
    "steps": [
      {
        "instruction": "Walk to bus stop",
        "mode": "WALK",
        "durationSeconds": 420,
        "distanceMeters": 420
      },
      {
        "instruction": "Take Bus 138 towards City Hall",
        "mode": "BUS",
        "durationSeconds": 720,
        "distanceMeters": 0,
        "line": "138"
      },
      {
        "instruction": "Walk to destination",
        "mode": "WALK",
        "durationSeconds": 240,
        "distanceMeters": 192
      }
    ]
  }
}
```

#### 失败

```json
{
  "error": "No route found",
  "details": "Exceeded quota limit or no path between points"
}
```

### 3) 近实时到站（可选增强）

#### `GET /api/arrival?stopCode=<BUS_STOP_CODE>`

- 暂为可选：若未配置 `LTA_BUS_ARRIVAL_URL`，返回明确提示。

## 缺省与错误码（约定）

- 缺省时间：本地时间（SGT）
- `401/403`：返回 token 相关错误信息，前端展示“请刷新凭证/重试”
- `404`：无结果或不可达，前端展示替代建议（调换出发/目的地字样）
- `429`：限流，前端建议稍后重试

## 数据展示字段（前端必须显示）

- 总耗时（秒/分钟）
- 步行距离（米）
- 上车点与下车点（文本）
- 路线解释（自然语言）
- 错误提示和 fallback 状态
