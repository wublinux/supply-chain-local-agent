# Obsidian 与 Agent 工具集成评估

评估日期：2026-08-13。

## 当前推荐架构

```text
Obsidian Vault（人工知识真源）
  ├─ Claudian + Pi：日常阅读、修改、查询和交接
  ├─ Pi 原生知识库扩展：审核边界、引用和交接工具
  └─ SQLite/FTS/Embedding：由 Vault 派生的检索索引

已部署：只读供应链知识库 MCP Server
  ├─ Gemini CLI
  ├─ Pi MCP Adapter
  └─ 其他 MCP 客户端
```

## Claudian

结论：最适合作为当前 Obsidian 内的 Agent 入口，优先级最高。

- 官方仓库当前支持 Claude Code、Codex、Grok、OpenCode 和 Pi；Vault 会作为 Agent 工作目录。
- 支持侧边栏聊天、行内编辑、`@` 文件引用、Skills、计划模式和会话管理。
- 对本项目而言，可直接复用现有 Pi 模型中转站和 Pi 知识库扩展，无需再建设一套聊天界面。
- 风险：它是桌面社区插件；被附加到对话的笔记、图片及工具结果会发送给所选模型提供商。公司资料应继续遵循批准的中转站和最小上下文原则。

官方来源：[YishenTu/claudian](https://github.com/YishenTu/claudian)。

## Pi MCP Adapter

结论：已在项目私有 Vault 中安装并连接供应链只读 MCP；后续可继续统一管理外部 MCP 服务。

- 它把大量 MCP 工具压缩为一个按需发现的代理工具，减少工具 Schema 长期占用上下文。
- 支持标准 `.mcp.json`、延迟连接、工具缓存、OAuth、stdio/HTTP MCP，以及从其他客户端配置导入。
- Pi 日常工作仍优先使用原生扩展；Adapter 提供同一知识接口的兼容验收，并可在以后统一接入天气、新闻、浏览器、Google Drive 或企业系统。
- 当前供应链 MCP 暴露 `kb_status`、`kb_search`、`kb_get`、`system_troubleshoot`、`vendor_support_search` 和 `vessel_lookup` 六个只读工具。

官方来源：[nicobailon/pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter)。

## Gemini CLI

结论：已安装并成功连接供应链 MCP，适合作为第二客户端和批处理/评测工具，不替换当前 Pi 主 Agent。

- Google 官方开源，支持大上下文、文件/终端工具、Web/Search、非交互 JSON 输出、Skills、扩展和 MCP。
- 已通过 `gemini mcp add` 接入供应链知识库 MCP Server；Gemini 模型调用仍需用户在本机完成 Google 登录或配置 `GEMINI_API_KEY`。
- 当前不建议直接让 Gemini CLI 无约束遍历包含合同和联系人附件的整个 Vault；应通过只读 MCP 工具和审核过滤暴露知识。
- 这能让 Pi 与 Gemini 共享同一知识接口，又保持权限、引用和审核逻辑一致。

官方来源：[google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)、[CLI MCP 管理命令](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/cli-reference.md#mcp-server-management)。

## 实施顺序

1. 先打开本地 Obsidian Vault，检查迁移笔记和附件。
2. 安装 Claudian，选择 Pi 作为后端，继续使用现有 Pi 模型配置。
3. 保留当前 Pi 原生知识库扩展作为受审核查询与交接工具。
4. 只读供应链 MCP Server 已实现并接入 Gemini CLI 和 Pi MCP Adapter，提供知识检索、SAP/CRM 内部故障排查、SAP/Microsoft 官方文档候选检索和 MMSI 船舶动态工具。
5. 对任何写入 Vault、批准知识或创建交接的 MCP 操作设置显式人工确认。
