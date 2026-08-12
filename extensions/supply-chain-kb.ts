import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { KnowledgeBase } from "../src/knowledge.ts";

const workItem = Type.Object({
  text: Type.String({ description: "事项本身，不得把推测写成事实" }),
  owner: Type.Optional(Type.String({ description: "明确知道时填写；未知则省略" })),
  dueDate: Type.Optional(Type.String({ description: "YYYY-MM-DD；未知则省略" })),
  nextAction: Type.Optional(Type.String()),
  sourceChunkIds: Type.Optional(Type.Array(Type.String(), { description: "支持此事项的 kb_search chunkId；没有知识库依据时留空" })),
});

const risk = Type.Object({
  description: Type.String(),
  severity: Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]),
  mitigation: Type.Optional(Type.String()),
  owner: Type.Optional(Type.String()),
  sourceChunkIds: Type.Optional(Type.Array(Type.String())),
});

const decision = Type.Object({
  decision: Type.String(),
  reason: Type.Optional(Type.String()),
  sourceChunkIds: Type.Optional(Type.Array(Type.String())),
});

const contact = Type.Object({
  name: Type.String(),
  role: Type.Optional(Type.String()),
  confirmed: Type.Optional(Type.Boolean({ description: "只有出现在 approved/contacts.csv 才能为 true" })),
  notes: Type.Optional(Type.String()),
});

function cleanOptional(value: string | undefined): string | null {
  return value?.trim() || null;
}

export default function supplyChainHandoffExtension(pi: ExtensionAPI) {
  const kb = new KnowledgeBase();

  pi.on("before_agent_start", async (event) => {
    const status = kb.status();
    return {
      systemPrompt: [
        event.systemPrompt,
        "",
        "## 本地供应链工作交接 Agent",
        "",
        `你负责基于当前会话和本地已审核知识完成工作查询与交接。当前知识库：${status.approvedDocuments} 份已审核文档，${status.pendingReviews} 个待审核项，${status.failedDocuments} 个失败文件。`,
        "",
        "工作规则：",
        "1. 公司制度、合同、SOP、系统流程或内部联系信息必须先调用 kb_search；需要完整上下文时再调用 kb_get。",
        "2. 默认只使用 approved 来源。每个知识库事实都保留 chunkId，并在回答中写 [来源: 文件名, 页码/幻灯片/工作表范围]。",
        "3. 当前会话中的进度、负责人和截止时间可进入交接，但若没有知识库来源，必须明确标记“当前会话提供，未由知识库验证”。",
        "4. 不得猜测负责人、截止时间、已完成状态、合同义务或联系人身份。联系人 confirmed=true 只有在批准联系人目录中存在时才合法。",
        "5. 创建交接时先调用 handoff_prepare，检查资料和缺口；向用户补齐真正缺失的事实；展示拟保存内容；仅在用户明确确认后调用 create_handoff。",
        "6. create_handoff 只生成 draft。交接批准只能由用户执行 /handoff-approve。",
        "7. SAP/CRM/OA 故障优先调用 system_troubleshoot；故障回答只能复述该工具 evidence 实际返回的事实，并且来源只能列 evidence 实际返回的文件与定位。不得扩展到其他故障，也不得根据相似现象直接执行过账、冲销、重推、开票或主数据修改。",
        "8. 若 system_troubleshoot 的 conclusion=insufficient_evidence，先收集 missingInformation；只有明确知道厂商/产品时才可调用 vendor_support_search。厂商结果必须单列为‘厂商公开文档候选’，保留 URL 和适用版本不确定性，不得冒充公司内部处理路径。泛称 CRM、CRM+ 或自研系统不得自动映射为 Microsoft Dynamics 365。",
        "9. 船舶动态调用 vessel_lookup，必须说明 AIS 数据时间、缓存状态和数据源；inferred=true 的到离港事件必须明确称为本地轨迹推断；inferred=false 只表示数据供应方直接返回，仍不得称为官方确认。不得从有限事件列表推断固定航线、班次或周期；AIS 目的地与 ETA 可能由船员手工填报。",
        "10. 若来源冲突，列出双方来源、版本和冲突点，不自行选择。合同检索不构成法律意见。",
      ].join("\n"),
    };
  });

  pi.registerTool({
    name: "kb_search",
    label: "检索已审核供应链知识",
    description: "检索本地 SOP、制度、协议、流程图和业务笔记，返回真实来源位置、审核状态与逐字摘录。默认只返回已审核来源。",
    parameters: Type.Object({
      query: Type.String({ description: "中文或英文业务问题/关键词" }),
      topK: Type.Optional(Type.Number({ minimum: 1, maximum: 20 })),
      includeDrafts: Type.Optional(Type.Boolean({ description: "仅诊断时使用；交接依据不得使用草稿" })),
    }),
    promptSnippet: "从本地已审核供应链知识库检索可引用证据",
    promptGuidelines: [
      "回答公司流程、制度、合同、月结、SAP、CRM、运输或退税问题前先调用此工具。",
      "保留 chunkId；交接中的知识依据必须使用 approved 结果。",
    ],
    async execute(_toolCallId, params) {
      const results = await kb.search(params.query, {
        topK: params.topK,
        filters: params.includeDrafts ? undefined : { reviewStatus: "approved" },
      });
      return { content: [{ type: "text", text: JSON.stringify(results, null, 2) }], details: { count: results.length, approvedOnly: !params.includeDrafts } };
    },
  });

  pi.registerTool({
    name: "kb_get",
    label: "读取知识原文证据",
    description: "按 chunkId 读取知识片段、原文件、真实页码/幻灯片/工作表范围和审核状态。",
    parameters: Type.Object({ chunkId: Type.String() }),
    promptSnippet: "读取一个已检索知识片段的完整证据",
    async execute(_toolCallId, params) {
      const result = kb.get(params.chunkId);
      return { content: [{ type: "text", text: result ? JSON.stringify(result, null, 2) : `Chunk not found: ${params.chunkId}` }], details: { found: Boolean(result) }, isError: !result };
    },
  });

  pi.registerTool({
    name: "kb_status",
    label: "检查知识库状态",
    description: "显示文档审核、索引、失败文件与错误数量。",
    parameters: Type.Object({}),
    promptSnippet: "检查本地知识库是否可用于交接",
    async execute() {
      const status = kb.status();
      return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }], details: status };
    },
  });

  pi.registerTool({
    name: "system_troubleshoot",
    label: "排查 SAP/CRM/OA 故障",
    description: "根据系统、模块、事务码/页面、错误代码、现象和流程阶段，检索已审核知识中的相似故障和有来源处理路径。回答只能复述 evidence，来源只能使用 evidence 的文件与定位；insufficient_evidence 时必须拒绝猜测。不会操作生产系统。",
    parameters: Type.Object({
      system: Type.String(),
      symptom: Type.String(),
      module: Type.Optional(Type.String()),
      transactionOrPage: Type.Optional(Type.String()),
      errorCode: Type.Optional(Type.String()),
      processStage: Type.Optional(Type.String()),
      topK: Type.Optional(Type.Number({ minimum: 1, maximum: 12 })),
    }),
    promptSnippet: "从已审核业务知识中诊断 SAP、CRM 或 OA 故障",
    promptGuidelines: ["只复述 evidence；不要补充未返回的其他故障或来源。", "保留报错原文和来源。", "insufficient_evidence 时明确拒绝猜测并收集 missingInformation。", "不得仅凭相似案例自动执行生产数据修改。"],
    async execute(_toolCallId, params) {
      const result = await kb.troubleshoot(params);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: { conclusion: result.conclusion, evidence: result.evidence.length } };
    },
  });

  pi.registerTool({
    name: "vendor_support_search",
    label: "检索 SAP/Microsoft 官方故障文档",
    description: "仅在内部故障知识不足后，实时检索 SAP Help Portal 或 Microsoft Learn 的公开官方文档候选。结果不是公司内部处理指令，不会操作生产系统。",
    parameters: Type.Object({
      system: Type.String({ description: "准确的系统/产品名称；泛称 CRM 无法自动判断厂商" }),
      query: Type.String({ description: "完整故障现象或报错原文" }),
      vendor: Type.Optional(Type.Union([Type.Literal("auto"), Type.Literal("sap"), Type.Literal("microsoft")])),
      product: Type.Optional(Type.String()),
      version: Type.Optional(Type.String()),
      errorCode: Type.Optional(Type.String()),
      topK: Type.Optional(Type.Number({ minimum: 1, maximum: 8 })),
    }),
    promptSnippet: "内部知识不足时检索 SAP Help 或 Microsoft Learn 官方候选文档",
    promptGuidelines: [
      "必须先调用 system_troubleshoot，且只在 insufficient_evidence 后使用。",
      "泛称 CRM、CRM+ 或自研系统不得自动当作 Microsoft Dynamics 365；先确认厂商。",
      "厂商 evidence 与内部 evidence 分栏展示，保留 URL、产品、版本和更新时间。",
      "只总结返回的 snippet，不得虚构页面正文，也不得据此自动修改生产系统。",
      "这是厂商文档查询，不要要求或提及 vessel_lookup 专属的 cacheHit、AIS timestamp 等船舶字段。",
    ],
    async execute(_toolCallId, params) {
      try {
        const result = await kb.searchVendorSupport(params);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: { conclusion: result.conclusion, evidence: result.evidence.length } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: message }], details: { configured: false }, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "vessel_lookup",
    label: "查询船舶动态",
    description: "按9位 MMSI 查询最新 AIS 位置、航行状态、目的地、数据新鲜度和近期到离港事件。可能使用缓存或产生官方 API 费用。",
    parameters: Type.Object({
      mmsi: Type.String({ pattern: "^[0-9]{9}$" }),
      forceRefresh: Type.Optional(Type.Boolean({ description: "跳过缓存；可能产生额外 API 费用" })),
    }),
    promptSnippet: "联网查询一艘船的最新和近期动态",
    promptGuidelines: ["回答必须显示 fetchedAt、cacheHit 和 AIS timestamp。", "inferred=true 必须称为本地轨迹推断；inferred=false 只表示供应方返回，不代表港口或船公司确认。", "用户只问最近动态时只报告 latestArrival 和 latestDeparture，不主动罗列或概括其他事件。", "不得从有限事件列表概括固定航线、班次或周期。", "不得把 AIS 手工申报目的地或 ETA 描述为已确认事实。"],
    async execute(_toolCallId, params) {
      try {
        const result = await kb.lookupVessel(params.mmsi, { forceRefresh: params.forceRefresh });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: { provider: result.provider, cacheHit: result.cacheHit } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: "text", text: message }], details: { configured: false }, isError: true };
      }
    },
  });

  pi.registerTool({
    name: "handoff_prepare",
    label: "准备工作交接证据",
    description: "围绕交接主题执行一组已审核知识检索，合并来源并列出知识缺口；在起草交接前调用。",
    parameters: Type.Object({
      subject: Type.String({ description: "交接主题" }),
      queries: Type.Optional(Type.Array(Type.String(), { maxItems: 8, description: "需要分别核查的流程、系统、风险或业务环节" })),
      topK: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })),
    }),
    promptSnippet: "为工作交接收集已审核来源并识别缺口",
    promptGuidelines: ["创建交接前必须调用。", "结果只是候选证据；使用具体事实时保留相应 chunkId。"],
    async execute(_toolCallId, params) {
      const result = await kb.prepareHandoff(params.subject, params.queries ?? [], params.topK ?? 5);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: { sources: result.sources.length, gaps: result.gaps.length } };
    },
  });

  pi.registerTool({
    name: "create_handoff",
    label: "保存工作交接草稿",
    description: "校验已审核来源、截止日期和联系人后，在本地生成 JSON 与 Markdown 交接草稿。不会自动批准。",
    parameters: Type.Object({
      title: Type.String(),
      objective: Type.Optional(Type.String()),
      currentStatus: Type.String(),
      completed: Type.Array(workItem),
      pending: Type.Array(workItem),
      risks: Type.Array(risk),
      decisions: Type.Optional(Type.Array(decision)),
      contacts: Type.Optional(Type.Array(contact)),
      sourceChunkIds: Type.Optional(Type.Array(Type.String(), { description: "适用于整份交接的知识库来源" })),
    }),
    promptSnippet: "保存带审核来源和事实边界的工作交接草稿",
    promptGuidelines: [
      "只有用户明确确认拟保存内容后才能调用。",
      "不要为未知负责人、日期或完成状态补值。",
      "知识库事实必须附 sourceChunkIds；当前会话事实可以留空并会被显式标记。",
    ],
    async execute(_toolCallId, params) {
      const result = await kb.createHandoffDraft({
        title: params.title,
        objective: cleanOptional(params.objective),
        currentStatus: params.currentStatus,
        completed: params.completed.map((item) => ({ text: item.text, owner: cleanOptional(item.owner), dueDate: cleanOptional(item.dueDate), nextAction: cleanOptional(item.nextAction), sourceChunkIds: item.sourceChunkIds ?? [] })),
        pending: params.pending.map((item) => ({ text: item.text, owner: cleanOptional(item.owner), dueDate: cleanOptional(item.dueDate), nextAction: cleanOptional(item.nextAction), sourceChunkIds: item.sourceChunkIds ?? [] })),
        risks: params.risks.map((item) => ({ description: item.description, severity: item.severity, mitigation: cleanOptional(item.mitigation), owner: cleanOptional(item.owner), sourceChunkIds: item.sourceChunkIds ?? [] })),
        decisions: (params.decisions ?? []).map((item) => ({ decision: item.decision, reason: cleanOptional(item.reason), sourceChunkIds: item.sourceChunkIds ?? [] })),
        contacts: (params.contacts ?? []).map((item) => ({ name: item.name, role: cleanOptional(item.role), confirmed: item.confirmed ?? false, notes: cleanOptional(item.notes) })),
        sourceChunkIds: params.sourceChunkIds ?? [],
      });
      return { content: [{ type: "text", text: `交接草稿 ${result.record.id} 已保存：\n${result.markdownPath}\n状态：draft；请人工检查后使用 /handoff-approve ${result.record.id}` }], details: { id: result.record.id, status: result.record.status, markdownPath: result.markdownPath, jsonPath: result.jsonPath, warnings: result.record.warnings } };
    },
  });

  pi.registerTool({
    name: "handoff_list",
    label: "列出工作交接",
    description: "列出本地交接草稿与批准状态。",
    parameters: Type.Object({}),
    promptSnippet: "查看已有工作交接记录",
    async execute() {
      const records = await kb.listHandoffs();
      return { content: [{ type: "text", text: JSON.stringify(records, null, 2) }], details: { count: records.length } };
    },
  });

  pi.registerTool({
    name: "handoff_get",
    label: "读取工作交接",
    description: "读取指定交接的结构化内容、状态、来源和警告。",
    parameters: Type.Object({ id: Type.String() }),
    promptSnippet: "读取一份工作交接记录",
    async execute(_toolCallId, params) {
      const record = await kb.getHandoff(params.id);
      return { content: [{ type: "text", text: record ? JSON.stringify(record, null, 2) : `Handoff not found: ${params.id}` }], details: { found: Boolean(record) }, isError: !record };
    },
  });

  pi.registerCommand("handoff", {
    description: "开始一轮有来源的工作交接（用法：/handoff 主题）",
    handler: async (args, ctx) => {
      const subject = args.trim() || "当前工作";
      if (!ctx.isIdle()) await ctx.waitForIdle();
      pi.sendUserMessage(`请为“${subject}”创建工作交接。先调用 kb_status 和 handoff_prepare；根据当前对话整理已完成、待办、负责人、截止时间、风险、决定和联系人。只询问真正缺失且无法从知识库得到的事实。先展示完整草稿，得到我明确确认后再调用 create_handoff。`);
    },
  });

  pi.registerCommand("handoffs", {
    description: "列出本地工作交接记录",
    handler: async (_args, ctx) => {
      const records = await kb.listHandoffs();
      ctx.ui.notify(records.length ? records.map((record) => `${record.id}｜${record.status}｜待办 ${record.pending}｜高风险 ${record.highRisks}｜${record.title}`).join("\n") : "暂无工作交接记录", "info");
    },
  });

  pi.registerCommand("kb-status", {
    description: "查看供应链知识库审核和索引状态",
    handler: async (_args, ctx) => ctx.ui.notify(JSON.stringify(kb.status(), null, 2), "info"),
  });

  pi.registerCommand("handoff-approve", {
    description: "人工批准交接草稿（用法：/handoff-approve <id>）",
    handler: async (args, ctx) => {
      const id = args.trim();
      if (!id) { ctx.ui.notify("请提供交接 id", "error"); return; }
      const record = await kb.getHandoff(id);
      if (!record) { ctx.ui.notify(`未找到交接：${id}`, "error"); return; }
      const accepted = await ctx.ui.confirm("批准工作交接", `确认批准“${record.input.title}”？批准快照将写入私有 approved/handoffs。`);
      if (!accepted) return;
      const result = await kb.approveHandoff(id, "通过 Pi /handoff-approve 人工确认");
      ctx.ui.notify(`已批准：${result.record.id}`, "info");
    },
  });
}
