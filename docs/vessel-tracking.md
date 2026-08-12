# 船舶动态数据方案

## 当前架构

```text
查询 MMSI
  ├─ 30分钟内已有 AISStream 本地数据 → 免费返回当前位置和航行状态
  │   └─ 有持续轨迹 + NGA 港口目录 → 推断近期到港/离港（非官方 PortCalls）
  ├─ 没有新鲜本地数据 → Digitraffic 免费查询芬兰水域 AIS + Portnet 事件
  ├─ Digitraffic 无记录 + 已配置 VesselFinder → 全球供应方 API 即时补查
  └─ 所有来源都不可用 → 明确返回配置/数据缺口，不抓取网页

AISStream WebSocket → watchlist → ais_latest / ais_observations (SQLite)
NGA World Port Index CSV → port_reference → AIS 地理围栏事件推断
Digitraffic REST → 芬兰水域实时 AIS + Portnet 港口事件（无需 Key）
VesselFinder Vessels + PortCalls → 30分钟缓存 → vessel_cache (SQLite)
```

AISStream 是免费全球实时流，但不是历史数据库；只有加入监控后新收到的广播才能查询，且不直接提供官方 PortCalls。[Digitraffic 海事开放接口](https://www.digitraffic.fi/en/marine-traffic/) 无需 Key，可立即返回芬兰水域的 AIS 和 Portnet 港口事件，但不覆盖全球。VesselFinder 可以立即按 MMSI 返回全球最新 AIS、Voyage 和到离港事件，但按信用点收费。本项目默认 `hybrid`，依次尝试本地 AISStream、Digitraffic 和 VesselFinder，避免无意义消耗信用点。

## 配置

所有 Key 只写入本地 `.env`：

```text
VESSEL_DATA_PROVIDER=hybrid
AISSTREAM_API_KEY=
AIS_HISTORY_DAYS=30
AIS_PORT_RADIUS_NM=8
AIS_PORT_MIN_DWELL_MINUTES=15
DIGITRAFFIC_BASE_URL=https://meri.digitraffic.fi
DIGITRAFFIC_USER=SupplyChainLocalAgent/0.4
VESSELFINDER_API_KEY=
```

创建 AISStream 免费 Key：<https://aisstream.io/> ；购买 VesselFinder API：<https://www.vesselfinder.com/vessel-positions-api>。

默认不请求 VesselFinder 卫星 AIS，因为单条信用点成本明显高于陆基数据。只有明确接受成本时才设置 `VESSELFINDER_INCLUDE_SATELLITE=true`。

Digitraffic 要求请求支持压缩，并建议使用不含个人信息的 `Digitraffic-User` 标识；默认值已满足要求。接口有频率限制，因此本项目先按单个 MMSI 查询位置，只有命中芬兰水域记录后才继续请求元数据和港口事件。
成功响应会在本地缓存最多 1 分钟，重复查询返回 `cacheHit=true`，避免一次问答连续消耗三次开放 API 请求。

## 免费采集

```bash
npm run dev -- vessel watch add 477123456 --label "船名"
npm run dev -- vessel watch list
npm run dev -- vessel watch run
```

采集器前台运行，`Ctrl+C` 停止；连接中断会指数退避重连。AISStream 单连接最多监控50个 MMSI。

## 免费到离港推断

从 [NGA World Port Index 官方页面](https://msi.nga.mil/Publications/WPI) 下载 `UpdatedPub150.csv`。NGA 将 CSV 标为官方内容版本并按月更新；本仓库不提交该外部数据文件。

```bash
npm run dev -- vessel ports import ~/Downloads/UpdatedPub150.csv
npm run dev -- vessel ports status
```

默认规则是：船舶在港口坐标 8 海里内、速度不高于 1.5 节或 AIS 状态为锚泊/靠泊，至少有两条位置记录且持续 15 分钟，才生成推断到港；之后首次出现移动或离开围栏的记录作为推断离港时间。半径、最短停留和历史窗口可通过上述环境变量调整。

这些事件始终返回 `source=ais_geofence_inference`、`inferred=true`，回答中必须称为“推断到港/离港”。采集器中途启动、AIS 漏报、锚地与港区边界都会影响精度，不能把它描述成港口、码头或船公司确认的 PortCalls。

## 查询

```bash
npm run dev -- vessel lookup 477123456
# 强制绕过缓存并调用即时补查，可能收费
npm run dev -- vessel lookup 477123456 --force-refresh
```

返回结果始终包含数据源、采集时间、缓存状态、AIS 更新时间、数据年龄、经纬度、速度、航向、导航状态和警告。Digitraffic 或 VesselFinder 命中时包含供应方 API 返回的近期到港/离港；免费 AISStream 历史足够时包含明确标注的推断事件，三者都提供“几天前”描述。`inferred=false` 只代表供应方直接返回，不能描述为港口或船公司已经确认，也不能从有限事件列表概括固定航线或班次。

AIS 的目的地和 ETA 可能由船员手工填报，不应当作港口或船公司确认信息；长时间未更新的位置也不能描述为当前精确位置。
