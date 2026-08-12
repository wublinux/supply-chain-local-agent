import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AppConfig, ExtractedPage, StructuredDocument } from "./types.js";

const sourceLocatorSchema = z.object({
  kind: z.enum(["pdf", "docx", "pptx", "xlsx", "image", "text"]),
  page: z.number().int().positive().optional(),
  slide: z.number().int().positive().optional(),
  hidden: z.boolean().optional(),
  sheet: z.string().optional(),
  range: z.string().optional(),
  label: z.string(),
});
const citationSchema = z.object({ page: z.number().int().positive(), quote: z.string(), locator: sourceLocatorSchema.optional() });
const nullableString = z.string().nullable();

export const structuredDocumentSchema = z.object({
  title: z.string(),
  documentType: z.enum(["company_policy", "framework_agreement", "sop", "flow_diagram", "handwritten_sop", "notes", "other"]),
  summary: z.string(),
  topics: z.array(z.string()),
  region: nullableString,
  transportMode: nullableString,
  ownerDepartment: nullableString,
  versionLabel: nullableString,
  effectiveDate: nullableString,
  riskLevel: z.enum(["high", "medium", "low"]),
  processSteps: z.array(z.object({
    stepNumber: z.number().int().positive(),
    title: z.string(),
    role: nullableString,
    preconditions: z.array(z.string()),
    inputs: z.array(z.string()),
    actions: z.array(z.string()),
    decisions: z.array(z.string()),
    outputs: z.array(z.string()),
    exceptions: z.array(z.string()),
    citations: z.array(citationSchema),
  })),
  flowNodes: z.array(z.object({
    id: z.string(), label: z.string(), role: nullableString,
    kind: z.enum(["start", "action", "decision", "end", "unknown"]),
    page: z.number().int().positive(),
  })),
  flowEdges: z.array(z.object({ from: z.string(), to: z.string(), condition: nullableString })),
  agreementClauses: z.array(z.object({
    category: z.enum(["term", "scope", "fees", "liability", "termination", "dispute", "other"]),
    summary: z.string(), citations: z.array(citationSchema),
  })),
  candidateContacts: z.array(z.object({ name: z.string(), role: nullableString, page: z.number().int().positive(), quote: z.string() })),
  missingFields: z.array(z.string()),
  warnings: z.array(z.string()),
});

function apiUrl(baseUrl: string, endpoint: string): string {
  return `${baseUrl.replace(/\/$/, "")}/${endpoint.replace(/^\//, "")}`;
}

function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const candidate = fenced ?? text;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("LLM response did not contain a JSON object");
  return JSON.parse(candidate.slice(start, end + 1));
}

export class OpenAICompatibleClient {
  constructor(private readonly config: AppConfig) {}

  get canChat(): boolean {
    return Boolean(this.config.llmBaseUrl && this.config.llmApiKey && this.config.textModel);
  }

  get canSee(): boolean {
    return Boolean(this.config.llmBaseUrl && this.config.llmApiKey && this.config.visionModel);
  }

  get canEmbed(): boolean {
    return Boolean(this.config.llmBaseUrl && this.config.llmApiKey && this.config.embeddingModel);
  }

  private async post(endpoint: string, body: unknown): Promise<any> {
    if (!this.config.llmBaseUrl || !this.config.llmApiKey) throw new Error("LLM_BASE_URL and LLM_API_KEY are required");
    const response = await fetch(apiUrl(this.config.llmBaseUrl, endpoint), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.config.llmApiKey}` },
      body: JSON.stringify(body),
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`LLM API ${response.status}: ${raw.slice(0, 500)}`);
    return JSON.parse(raw);
  }

  async visionTranscribe(imagePath: string, pageNumber: number): Promise<{ text: string; confidence: number }> {
    if (!this.config.visionModel) throw new Error("LLM_VISION_MODEL is required for scanned pages and images");
    const bytes = await readFile(imagePath);
    const extension = path.extname(imagePath).toLowerCase();
    const mime = extension === ".png" ? "image/png" : extension === ".webp" ? "image/webp" : "image/jpeg";
    const payload = await this.post("chat/completions", {
      model: this.config.visionModel,
      temperature: 0,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: `逐字转录第 ${pageNumber} 页。保留标题、表格、编号、箭头、判断分支和手写修订痕迹。无法辨认处写[无法辨认]。不得补写。最后一行输出 CONFIDENCE:0到1。` },
          { type: "image_url", image_url: { url: `data:${mime};base64,${bytes.toString("base64")}` } },
        ],
      }],
    });
    const content = String(payload.choices?.[0]?.message?.content ?? "");
    const match = content.match(/CONFIDENCE\s*:\s*(0(?:\.\d+)?|1(?:\.0+)?)/i);
    return { text: content.replace(/\n?CONFIDENCE\s*:[^\n]+/i, "").trim(), confidence: match ? Number(match[1]) : 0.6 };
  }

  async structureDocument(filename: string, pages: ExtractedPage[]): Promise<StructuredDocument> {
    if (!this.config.textModel) throw new Error("LLM_TEXT_MODEL is required");
    const evidence = pages.map((page) => `--- PAGE ${page.pageNumber} ${page.locator?.label ?? ""} ---\n${page.text}${page.visualText ? `\n[VISUAL]\n${page.visualText}` : ""}`).join("\n").slice(0, 180_000);
    const prompt = `你是供应链知识治理助手。只根据下面按页编号的证据生成JSON，不得猜测。

规则：
1. 缺失标量必须为null，缺失集合为空数组。
2. citations.quote必须逐字来自对应PAGE；不得把摘要写进quote。
3. 公司制度和协议riskLevel=high；SOP、手写SOP、流程图=medium；普通笔记=low。
4. 从文档发现的人名仅放candidateContacts，不得认定为有效联系人。
5. effectiveDate使用YYYY-MM-DD，无法确定则null。
6. documentType只能是company_policy/framework_agreement/sop/flow_diagram/handwritten_sop/notes/other。
7. 输出纯JSON，字段必须完整。

JSON结构：
{
 "title":"", "documentType":"other", "summary":"", "topics":[],
 "region":null, "transportMode":null, "ownerDepartment":null,
 "versionLabel":null, "effectiveDate":null, "riskLevel":"low",
 "processSteps":[{"stepNumber":1,"title":"","role":null,"preconditions":[],"inputs":[],"actions":[],"decisions":[],"outputs":[],"exceptions":[],"citations":[{"page":1,"quote":""}]}],
 "flowNodes":[{"id":"n1","label":"","role":null,"kind":"unknown","page":1}],
 "flowEdges":[{"from":"n1","to":"n2","condition":null}],
 "agreementClauses":[{"category":"other","summary":"","citations":[{"page":1,"quote":""}]}],
 "candidateContacts":[{"name":"","role":null,"page":1,"quote":""}],
 "missingFields":[], "warnings":[]
}

文件名：${filename}
${evidence}`;
    const payload = await this.post("chat/completions", {
      model: this.config.textModel,
      temperature: 0,
      messages: [{ role: "user", content: prompt }],
    });
    const content = String(payload.choices?.[0]?.message?.content ?? "");
    return structuredDocumentSchema.parse(extractJson(content));
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (!this.config.embeddingModel) throw new Error("EMBEDDING_MODEL is required");
    const payload = await this.post("embeddings", { model: this.config.embeddingModel, input: texts });
    const sorted = [...(payload.data ?? [])].sort((a, b) => a.index - b.index);
    return sorted.map((item) => item.embedding as number[]);
  }

  async rerank(query: string, candidates: Array<{ id: string; content: string }>): Promise<string[]> {
    if (!this.canChat || candidates.length < 2) return candidates.map((item) => item.id);
    const prompt = `根据问题对候选知识片段排序。只输出JSON：{"ids":["id"]}。不得改写片段。\n问题：${query}\n候选：\n${candidates.map((item) => `[${item.id}] ${item.content}`).join("\n")}`;
    const payload = await this.post("chat/completions", {
      model: this.config.textModel,
      temperature: 0,
      messages: [{ role: "user", content: prompt }],
    });
    const parsed = extractJson(String(payload.choices?.[0]?.message?.content ?? "")) as { ids?: string[] };
    const valid = (parsed.ids ?? []).filter((id) => candidates.some((candidate) => candidate.id === id));
    return [...valid, ...candidates.map((item) => item.id).filter((id) => !valid.includes(id))];
  }

  async answer(question: string, sources: Array<{ id: string; filename: string; location: string; quote: string; content: string; draft: boolean }>): Promise<string> {
    if (!this.canChat) throw new Error("Text LLM is not configured");
    const context = sources.map((source) => `[${source.id}] 文件=${source.filename} 位置=${source.location} 状态=${source.draft ? "未审核" : "已审核"}\n原文=${source.quote}\n上下文=${source.content}`).join("\n\n");
    const prompt = `只根据给定资料回答问题。每个实质性结论后必须写 [来源: 文件名, 位置]，位置必须逐字使用资料给出的页码、幻灯片号或工作表单元格范围。未审核资料必须明确标注。资料不足时只回答“知识库暂无可靠依据”，并说明缺少什么。框架协议内容只做条款检索，不提供法律意见。\n\n问题：${question}\n\n资料：\n${context}`;
    const payload = await this.post("chat/completions", {
      model: this.config.textModel,
      temperature: 0,
      messages: [{ role: "user", content: prompt }],
    });
    return String(payload.choices?.[0]?.message?.content ?? "").trim();
  }
}
