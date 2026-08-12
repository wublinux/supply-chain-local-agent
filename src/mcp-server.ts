#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod/v4";
import { KnowledgeBase } from "./knowledge.js";

function jsonResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true } as const;

export function buildSupplyChainMcpServer(kb = new KnowledgeBase()): McpServer {
  const server = new McpServer({ name: "supply-chain-agent", version: "0.4.0" });

  server.registerTool("kb_status", {
    title: "供应链知识库状态",
    description: "检查本地供应链知识库的文档、审核、索引和失败状态。只读。",
    inputSchema: z.object({}),
    annotations: readOnly,
  }, async () => jsonResult(kb.status()));

  server.registerTool("kb_search", {
    title: "检索已审核供应链知识",
    description: "检索 SOP、SAP/CRM 故障、制度、协议、流程图和业务笔记，返回来源文件、页码/幻灯片/工作表及逐字证据。默认只返回 approved。",
    inputSchema: z.object({
      query: z.string().min(1).describe("业务问题、故障原文或关键词"),
      topK: z.number().int().min(1).max(20).optional(),
      includeDrafts: z.boolean().optional().default(false),
    }),
    annotations: readOnly,
  }, async ({ query, topK, includeDrafts }) => jsonResult(await kb.search(query, {
    topK,
    filters: includeDrafts ? undefined : { reviewStatus: "approved" },
  })));

  server.registerTool("kb_get", {
    title: "读取知识原文证据",
    description: "按 kb_search 返回的 chunkId 读取完整片段、审核状态和真实来源定位。只读。",
    inputSchema: z.object({ chunkId: z.string().min(1) }),
    annotations: readOnly,
  }, async ({ chunkId }) => {
    const result = kb.get(chunkId);
    return result ? jsonResult(result) : { ...errorResult(`Chunk not found: ${chunkId}`) };
  });

  server.registerTool("system_troubleshoot", {
    title: "SAP/CRM 故障排查",
    description: "根据系统、模块、事务码/页面、报错代码、现象和流程阶段，从已审核知识中查找处理路径。客户端只能复述 evidence 并引用其实际文件与定位；insufficient_evidence 时必须拒绝猜测。不会自动操作生产系统。",
    inputSchema: z.object({
      system: z.string().min(1).describe("例如 SAP、CRM+、海外 CRM、OA"),
      symptom: z.string().min(1).describe("完整故障现象或报错原文"),
      module: z.string().optional(),
      transactionOrPage: z.string().optional().describe("SAP 事务码或 CRM 菜单/页面"),
      errorCode: z.string().optional(),
      processStage: z.string().optional(),
      topK: z.number().int().min(1).max(12).optional(),
    }),
    annotations: readOnly,
  }, async (input) => jsonResult(await kb.troubleshoot(input)));

  server.registerTool("vendor_support_search", {
    title: "检索官方厂商故障文档",
    description: "仅在本地 system_troubleshoot 返回 insufficient_evidence 后，实时检索 SAP Help Portal 或 Microsoft Learn 的公开官方文档候选。厂商资料与企业内部处理路径严格分开，只读且不会操作生产系统。",
    inputSchema: z.object({
      system: z.string().min(1).describe("准确的系统/产品名称；泛称 CRM 无法自动判断厂商"),
      query: z.string().min(1).describe("完整故障现象或报错原文"),
      vendor: z.enum(["auto", "sap", "microsoft"]).optional().default("auto"),
      product: z.string().optional(),
      version: z.string().optional(),
      errorCode: z.string().optional(),
      topK: z.number().int().min(1).max(8).optional(),
    }),
    annotations: { ...readOnly, openWorldHint: true },
  }, async (input) => {
    try { return jsonResult(await kb.searchVendorSupport(input)); }
    catch (error) { return errorResult(error); }
  });

  server.registerTool("vessel_lookup", {
    title: "按 MMSI 查询船舶动态",
    description: "使用已配置的 AIS 数据源查询船舶当前位置、航行状态、数据新鲜度、目的地及近期到离港事件。结果明确标注缓存、时间和事件来源；inferred=true 表示本地轨迹推断，inferred=false 仅表示供应方直接返回，均不代表港口或船公司确认。",
    inputSchema: z.object({
      mmsi: z.string().regex(/^\d{9}$/).describe("9位 MMSI"),
      forceRefresh: z.boolean().optional().default(false).describe("跳过本地缓存；付费数据源会产生额外费用"),
    }),
    annotations: { ...readOnly, openWorldHint: true },
  }, async ({ mmsi, forceRefresh }) => {
    try { return jsonResult(await kb.lookupVessel(mmsi, { forceRefresh })); }
    catch (error) { return errorResult(error); }
  });

  return server;
}

export function serveSupplyChainMcp() {
  return serveStdio(() => buildSupplyChainMcpServer());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handle = serveSupplyChainMcp();
  process.on("SIGINT", () => { void handle.close(); });
  process.on("SIGTERM", () => { void handle.close(); });
}
