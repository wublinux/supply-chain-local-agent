# 船舶动态数据方案

## 当前架构

```text
查询 MMSI
  ├─ 30分钟内已有 AISStream 本地数据 → 免费返回当前位置和航行状态
  ├─ 没有新鲜本地数据 + 已配置 VesselFinder → 官方 API 即时补查
  └─ 两者都不可用 → 明确返回配置/数据缺口，不抓取网页

AISStream WebSocket → watchlist → ais_latest / ais_observations (SQLite)
VesselFinder Vessels + PortCalls → 30分钟缓存 → vessel_cache (SQLite)
```

AISStream 是免费全球实时流，但不是历史数据库；只有加入监控后新收到的广播才能查询，且不直接提供官方 PortCalls。VesselFinder 可以立即按 MMSI 返回最新 AIS、Voyage 和到离港事件，但按信用点收费。本项目默认 `hybrid`，优先免费数据，避免无意义消耗信用点。

## 配置

所有 Key 只写入本地 `.env`：

```text
VESSEL_DATA_PROVIDER=hybrid
AISSTREAM_API_KEY=
VESSELFINDER_API_KEY=
```

创建 AISStream 免费 Key：<https://aisstream.io/> ；购买 VesselFinder API：<https://www.vesselfinder.com/vessel-positions-api>。

默认不请求 VesselFinder 卫星 AIS，因为单条信用点成本明显高于陆基数据。只有明确接受成本时才设置 `VESSELFINDER_INCLUDE_SATELLITE=true`。

## 免费采集

```bash
npm run dev -- vessel watch add 477123456 --label "船名"
npm run dev -- vessel watch list
npm run dev -- vessel watch run
```

采集器前台运行，`Ctrl+C` 停止；连接中断会指数退避重连。AISStream 单连接最多监控50个 MMSI。

## 查询

```bash
npm run dev -- vessel lookup 477123456
# 强制绕过缓存并调用即时补查，可能收费
npm run dev -- vessel lookup 477123456 --force-refresh
```

返回结果始终包含数据源、采集时间、缓存状态、AIS 更新时间、数据年龄、经纬度、速度、航向、导航状态和警告。VesselFinder 可用时还包含近期到港/离港及“几天前”描述。

AIS 的目的地和 ETA 可能由船员手工填报，不应当作港口或船公司确认信息；长时间未更新的位置也不能描述为当前精确位置。
