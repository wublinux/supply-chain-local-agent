import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { dataPaths } from "./config.js";
import { openDatabase } from "./database.js";
import { searchKnowledge } from "./search.js";
import type { AppConfig, HandoffDraftInput, HandoffRecord, HandoffSource, SearchResult } from "./types.js";

const nullableText = z.string().trim().min(1).nullable();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "Invalid calendar date").nullable();
const sourceIds = z.array(z.string().trim().min(1)).default([]);

const workItemSchema = z.object({
  text: z.string().trim().min(1),
  owner: nullableText.default(null),
  dueDate: date.default(null),
  nextAction: nullableText.default(null),
  sourceChunkIds: sourceIds,
});

const riskSchema = z.object({
  description: z.string().trim().min(1),
  severity: z.enum(["high", "medium", "low"]),
  mitigation: nullableText.default(null),
  owner: nullableText.default(null),
  sourceChunkIds: sourceIds,
});

const decisionSchema = z.object({
  decision: z.string().trim().min(1),
  reason: nullableText.default(null),
  sourceChunkIds: sourceIds,
});

const contactSchema = z.object({
  name: z.string().trim().min(1),
  role: nullableText.default(null),
  confirmed: z.boolean().default(false),
  notes: nullableText.default(null),
});

export const handoffDraftInputSchema = z.object({
  title: z.string().trim().min(1).max(120),
  objective: nullableText.default(null),
  currentStatus: z.string().trim().min(1),
  completed: z.array(workItemSchema).default([]),
  pending: z.array(workItemSchema).default([]),
  risks: z.array(riskSchema).default([]),
  decisions: z.array(decisionSchema).default([]),
  contacts: z.array(contactSchema).default([]),
  sourceChunkIds: sourceIds,
}).refine((value) => value.completed.length + value.pending.length > 0, "At least one completed or pending item is required");

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let value = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (character === '"' && quoted && line[index + 1] === '"') { value += '"'; index += 1; }
    else if (character === '"') quoted = !quoted;
    else if (character === "," && !quoted) { cells.push(value.trim()); value = ""; }
    else value += character;
  }
  cells.push(value.trim());
  return cells;
}

async function confirmedContactNames(config: AppConfig): Promise<Set<string>> {
  const filePath = path.join(dataPaths(config).approved, "contacts.csv");
  try {
    const lines = (await readFile(filePath, "utf8")).split(/\r?\n/).filter(Boolean);
    if (!lines.length) return new Set();
    const headers = parseCsvLine(lines[0]!).map((header) => header.toLowerCase());
    const nameIndex = headers.indexOf("name");
    const confirmedIndex = headers.indexOf("confirmed");
    return new Set(lines.slice(1).map(parseCsvLine).filter((cells) => /^(1|true|yes|是)$/i.test(cells[confirmedIndex] ?? "")).map((cells) => cells[nameIndex] ?? "").filter(Boolean));
  } catch { return new Set(); }
}

function allSourceIds(input: HandoffDraftInput): string[] {
  return [...new Set([
    ...input.sourceChunkIds,
    ...input.completed.flatMap((item) => item.sourceChunkIds),
    ...input.pending.flatMap((item) => item.sourceChunkIds),
    ...input.risks.flatMap((item) => item.sourceChunkIds),
    ...input.decisions.flatMap((item) => item.sourceChunkIds),
  ])];
}

function resolveSources(config: AppConfig, chunkIds: string[]): HandoffSource[] {
  if (!chunkIds.length) return [];
  const db = openDatabase(config);
  try {
    const placeholders = chunkIds.map(() => "?").join(",");
    const baseRows = db.prepare(`
      SELECT c.id AS chunkId, c.document_id AS documentId, c.quote, c.locator_json AS locatorJson,
             c.page_from AS pageFrom, d.filename, d.review_status AS reviewStatus, d.risk_level AS riskLevel
      FROM chunks c JOIN documents d ON d.id=c.document_id WHERE c.id IN (${placeholders})
    `).all(...chunkIds) as Array<{ chunkId: string; documentId: string; quote: string; locatorJson: string | null; pageFrom: number; filename: string; reviewStatus: HandoffSource["reviewStatus"]; riskLevel: HandoffSource["riskLevel"] }>;
    const obsidianRows = db.prepare(`
      SELECT id AS chunkId, document_id AS documentId, quote, locator_json AS locatorJson,
             COALESCE(json_extract(locator_json, '$.page'), json_extract(locator_json, '$.slide'), 1) AS pageFrom,
             filename, review_status AS reviewStatus, risk_level AS riskLevel
      FROM obsidian_note_chunks WHERE id IN (${placeholders})
    `).all(...chunkIds) as typeof baseRows;
    const rows = [...baseRows, ...obsidianRows];
    const byId = new Map(rows.map((row) => [row.chunkId, row]));
    const missing = chunkIds.filter((id) => !byId.has(id));
    if (missing.length) throw new Error(`Unknown source chunk ids: ${missing.join(", ")}`);
    return chunkIds.map((id) => {
      const row = byId.get(id)!;
      if (row.reviewStatus !== "approved") throw new Error(`Handoff source is not approved: ${row.filename} (${row.reviewStatus})`);
      let location = `第${row.pageFrom}页`;
      try { location = row.locatorJson ? String(JSON.parse(row.locatorJson).label ?? location) : location; } catch { /* retain page fallback */ }
      return { chunkId: row.chunkId, documentId: row.documentId, filename: row.filename, location, quote: row.quote, reviewStatus: row.reviewStatus, riskLevel: row.riskLevel };
    });
  } finally { db.close(); }
}

function sourceMarkers(ids: string[], sourceIndex: Map<string, number>): string {
  const markers = ids.map((id) => sourceIndex.get(id)).filter((index): index is number => index !== undefined).map((index) => `[S${index}]`);
  return markers.length ? ` ${markers.join(" ")}` : " _依据：当前会话提供，未由知识库验证_";
}

function renderRecord(record: HandoffRecord): string {
  const index = new Map(record.sources.map((source, sourceIndex) => [source.chunkId, sourceIndex + 1]));
  const itemLine = (item: HandoffDraftInput["completed"][number], checked: boolean) => {
    const details = [item.owner ? `负责人：${item.owner}` : null, item.dueDate ? `截止：${item.dueDate}` : null, item.nextAction ? `下一步：${item.nextAction}` : null].filter(Boolean);
    return `- [${checked ? "x" : " "}] ${item.text}${details.length ? `（${details.join("；")}）` : ""}${sourceMarkers(item.sourceChunkIds, index)}`;
  };
  const riskLine = (risk: HandoffDraftInput["risks"][number]) => `- **${risk.severity.toUpperCase()}** ${risk.description}${risk.owner ? `（负责人：${risk.owner}）` : ""}${risk.mitigation ? `；缓解措施：${risk.mitigation}` : ""}${sourceMarkers(risk.sourceChunkIds, index)}`;
  const decisionLine = (decision: HandoffDraftInput["decisions"][number]) => `- ${decision.decision}${decision.reason ? `；原因：${decision.reason}` : ""}${sourceMarkers(decision.sourceChunkIds, index)}`;
  const contactLine = (contact: HandoffDraftInput["contacts"][number]) => `- ${contact.name}${contact.role ? `｜${contact.role}` : ""}｜${contact.confirmed ? "已确认" : "候选/待确认"}${contact.notes ? `｜${contact.notes}` : ""}`;
  const sourceLine = (source: HandoffSource, sourceIndex: number) => `- [S${sourceIndex + 1}] ${source.filename}，${source.location}（${source.reviewStatus}）\n  > ${source.quote.replace(/\n+/g, " ").slice(0, 320)}`;
  return `---\nid: ${record.id}\ntype: handoff\nstatus: ${record.status}\ncreated_at: ${record.createdAt}\nupdated_at: ${record.updatedAt}\napproved_at: ${record.approvedAt ?? "null"}\n---\n\n# ${record.input.title}\n\n> 事实边界：带 [S#] 的内容有已审核知识库依据；“当前会话提供”内容需要接收人再次确认。\n\n## 交接目标\n\n${record.input.objective ?? "未填写"}\n\n## 当前状态\n\n${record.input.currentStatus}${sourceMarkers(record.input.sourceChunkIds, index)}\n\n## 已完成事项\n\n${record.input.completed.map((item) => itemLine(item, true)).join("\n") || "- 暂无"}\n\n## 待处理事项\n\n${record.input.pending.map((item) => itemLine(item, false)).join("\n") || "- 暂无"}\n\n## 风险与阻塞\n\n${record.input.risks.map(riskLine).join("\n") || "- 暂无"}\n\n## 已作决定\n\n${record.input.decisions.map(decisionLine).join("\n") || "- 暂无"}\n\n## 对接人\n\n${record.input.contacts.map(contactLine).join("\n") || "- 暂无；不得从候选联系人中自动认定"}\n\n## 知识库来源\n\n${record.sources.map(sourceLine).join("\n") || "- 未引用知识库；全部事实来自当前会话，需人工确认"}\n\n## 校验提醒\n\n${record.warnings.map((warning) => `- ${warning}`).join("\n") || "- 无"}\n`;
}

function safeId(id: string): string {
  if (!/^[\p{L}\p{N}-]+$/u.test(id)) throw new Error("Invalid handoff id");
  return id;
}

async function writeRecord(config: AppConfig, record: HandoffRecord): Promise<{ jsonPath: string; markdownPath: string }> {
  const directory = path.join(dataPaths(config).review, "handoffs");
  await mkdir(directory, { recursive: true });
  const jsonPath = path.join(directory, `${record.id}.json`);
  const markdownPath = path.join(directory, `${record.id}.md`);
  const token = randomUUID();
  const jsonTemp = path.join(directory, `.${record.id}.${token}.json.tmp`);
  const markdownTemp = path.join(directory, `.${record.id}.${token}.md.tmp`);
  await writeFile(jsonTemp, JSON.stringify(record, null, 2), "utf8");
  await writeFile(markdownTemp, renderRecord(record), "utf8");
  await rename(jsonTemp, jsonPath);
  await rename(markdownTemp, markdownPath);
  return { jsonPath, markdownPath };
}

export async function createHandoffDraft(config: AppConfig, rawInput: unknown): Promise<{ record: HandoffRecord; jsonPath: string; markdownPath: string }> {
  const input = handoffDraftInputSchema.parse(rawInput) as HandoffDraftInput;
  const confirmed = await confirmedContactNames(config);
  const invalidContacts = input.contacts.filter((contact) => contact.confirmed && !confirmed.has(contact.name));
  if (invalidContacts.length) throw new Error(`Contacts marked confirmed but absent from approved/contacts.csv: ${invalidContacts.map((contact) => contact.name).join(", ")}`);
  const sources = resolveSources(config, allSourceIds(input));
  const warnings: string[] = [];
  if (!sources.length) warnings.push("未引用知识库，交接内容均来自当前会话，需要接收人复核");
  if ([...input.completed, ...input.pending].some((item) => !item.sourceChunkIds.length)) warnings.push("部分事项没有知识库依据，已标记为当前会话提供");
  if (input.contacts.some((contact) => !contact.confirmed)) warnings.push("包含候选或待确认联系人，不得视为权威联系人目录");
  const now = new Date().toISOString();
  const slug = input.title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 48).toLocaleLowerCase("zh-CN") || "handoff";
  const record: HandoffRecord = { id: `${now.slice(0, 10)}-${slug}-${randomUUID().slice(0, 8)}`, status: "draft", createdAt: now, updatedAt: now, approvedAt: null, reviewerNote: null, input, sources, warnings };
  return { record, ...(await writeRecord(config, record)) };
}

export async function listHandoffs(config: AppConfig): Promise<Array<Pick<HandoffRecord, "id" | "status" | "createdAt" | "updatedAt"> & { title: string; pending: number; highRisks: number }>> {
  const directory = path.join(dataPaths(config).review, "handoffs");
  try {
    const files = (await readdir(directory)).filter((file) => file.endsWith(".json") && !file.startsWith("."));
    const records = await Promise.all(files.map(async (file) => JSON.parse(await readFile(path.join(directory, file), "utf8")) as HandoffRecord));
    return records.map((record) => ({ id: record.id, status: record.status, createdAt: record.createdAt, updatedAt: record.updatedAt, title: record.input.title, pending: record.input.pending.length, highRisks: record.input.risks.filter((risk) => risk.severity === "high").length })).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function getHandoff(config: AppConfig, id: string): Promise<HandoffRecord | undefined> {
  try { return JSON.parse(await readFile(path.join(dataPaths(config).review, "handoffs", `${safeId(id)}.json`), "utf8")) as HandoffRecord; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export async function approveHandoff(config: AppConfig, id: string, note?: string): Promise<{ record: HandoffRecord; jsonPath: string; markdownPath: string }> {
  const record = await getHandoff(config, id);
  if (!record) throw new Error(`Handoff not found: ${id}`);
  const now = new Date().toISOString();
  const approved: HandoffRecord = { ...record, status: "approved", updatedAt: now, approvedAt: now, reviewerNote: note?.trim() || null };
  const paths = await writeRecord(config, approved);
  const approvedDir = path.join(dataPaths(config).approved, "handoffs");
  await mkdir(approvedDir, { recursive: true });
  await copyFile(paths.jsonPath, path.join(approvedDir, `${approved.id}.json`));
  await copyFile(paths.markdownPath, path.join(approvedDir, `${approved.id}.md`));
  return { record: approved, ...paths };
}

function resultToSource(result: SearchResult): HandoffSource {
  return { chunkId: result.chunkId, documentId: result.documentId, filename: result.filename, location: result.sourceLocator?.label ?? `第${result.pageFrom}页`, quote: result.quote, reviewStatus: result.reviewStatus, riskLevel: result.riskLevel };
}

export async function prepareHandoffEvidence(config: AppConfig, subject: string, queries: string[] = [], topK = 5): Promise<{ subject: string; queries: Array<{ query: string; count: number }>; sources: HandoffSource[]; gaps: string[] }> {
  const searchQueries = [...new Set([subject.trim(), ...queries.map((query) => query.trim())].filter(Boolean))].slice(0, 8);
  const sourceMap = new Map<string, HandoffSource>();
  const queryStatus: Array<{ query: string; count: number }> = [];
  const gaps: string[] = [];
  for (const query of searchQueries) {
    const results = await searchKnowledge(config, query, { topK, filters: { reviewStatus: "approved" }, rerank: true });
    queryStatus.push({ query, count: results.length });
    if (!results.length) gaps.push(`“${query}”没有已审核知识来源`);
    for (const result of results) if (!sourceMap.has(result.chunkId)) sourceMap.set(result.chunkId, resultToSource(result));
  }
  return { subject, queries: queryStatus, sources: [...sourceMap.values()].slice(0, 20), gaps };
}
