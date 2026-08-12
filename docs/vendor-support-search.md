# SAP / CRM 厂商文档兜底

`vendor_support_search` 是内部故障知识不足时的第二层只读检索，不是企业处理规则，也不是自动修复器。

## 数据源

- SAP：SAP Help Portal 自身使用的公开只读搜索入口，只保留 `PRODUCTION` 状态和 `help.sap.com` 链接；
- Microsoft：Microsoft Learn Search API，只保留 `learn.microsoft.com` 链接。

SAP Notes 与 KBA 通常需要 SAP for Me 权限，不在这个免密接口的承诺范围内。Microsoft 结果只适用于明确识别为 Dynamics 365、Microsoft CRM 或 Dataverse 的系统；`CRM`、`CRM+` 和企业自研系统不会自动映射为 Microsoft。

## 调用顺序

1. 先调用 `system_troubleshoot` 查已审核的内部知识；
2. 若返回 `insufficient_evidence`，收集事务码/页面、完整错误码、产品版本、业务阶段和影响范围；
3. 只有厂商与产品明确时才调用 `vendor_support_search`；
4. 将返回项标为“厂商公开文档候选”，单独展示 URL、产品、版本和日期；
5. 只总结工具返回的标题与摘要，不把未读取的网页正文写成事实。

无论结果是否命中，都不得自动执行过账、冲销、重推、开票、权限或主数据修改。生产处理仍需核对企业版本、组件、定制配置和授权流程。
