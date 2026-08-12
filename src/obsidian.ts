import { copyFile, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { dataPaths } from "./config.js";
import { openDatabase } from "./database.js";
import type { AgreementClause, AppConfig, FlowEdge, FlowNode, ProcessStep } from "./types.js";

interface DocumentRow {
  id: string; filename: string; originalPath: string; sha256: string; pageCount: number | null;
  documentType: string; title: string; summary: string; region: string | null;
  transportMode: string | null; ownerDepartment: string | null; versionLabel: string | null;
  effectiveDate: string | null; riskLevel: string; reviewStatus: string; processingStatus: string;
  metadataJson: string; processor: string | null; structuredAt: string | null;
}

interface ChunkRow {
  id: string; pageFrom: number; pageTo: number; heading: string; content: string; quote: string;
  locatorJson: string | null; reviewStatus: string;
}

const folders = [
  "00-Inbox", "10-SOP", "20-业务流程", "30-制度与合同", "40-系统与方案",
  "50-联系人", "60-案例与历史任务", "70-工作交接", "80-实时情报",
  "90-来源文档", "Attachments/Originals", "Attachments/Support", "Templates", ".obsidian",
] as const;

function safeName(value: string): string {
  return value.replace(/[\\/:*?"<>|#^[\]]/g, "-").replace(/\s+/g, " ").trim().slice(0, 120) || "未命名";
}

function yaml(value: unknown): string {
  if (value === null || value === undefined || value === "") return "null";
  return JSON.stringify(value);
}

function parseJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

function noteFolder(documentType: string): string {
  if (["sop", "handwritten_sop"].includes(documentType)) return "10-SOP";
  if (documentType === "flow_diagram") return "20-业务流程";
  if (["company_policy", "framework_agreement"].includes(documentType)) return "30-制度与合同";
  if (documentType === "notes") return "60-案例与历史任务";
  return "40-系统与方案";
}

function locatorLabel(chunk: ChunkRow): string {
  const locator = parseJson<{ label?: string }>(chunk.locatorJson, {});
  return locator.label ?? (chunk.pageFrom === chunk.pageTo ? `第${chunk.pageFrom}页` : `第${chunk.pageFrom}-${chunk.pageTo}页`);
}

function quoteBlock(value: string): string {
  return value.trim().split("\n").map((line) => `> ${line}`).join("\n");
}

function mermaid(nodes: FlowNode[], edges: FlowEdge[]): string {
  if (!nodes.length) return "";
  const ids = new Map(nodes.map((node, index) => [node.id, `N${index + 1}`]));
  const clean = (text: string) => text.replace(/["\n|]/g, " ").trim();
  const nodeLines = nodes.map((node) => `  ${ids.get(node.id)}["${clean(node.label)}${node.role ? `\\n${clean(node.role)}` : ""}"]`);
  const edgeLines = edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to)).map((edge) => `  ${ids.get(edge.from)} -->${edge.condition ? `|"${clean(edge.condition)}"|` : ""} ${ids.get(edge.to)}`);
  return `\n\`\`\`mermaid\nflowchart LR\n${[...nodeLines, ...edgeLines].join("\n")}\n\`\`\`\n`;
}

function renderSteps(steps: ProcessStep[]): string {
  if (!steps.length) return "";
  return `\n## 操作步骤\n\n${steps.map((step) => {
    const fields = [
      step.role ? `- 责任角色：${step.role}` : null,
      step.preconditions.length ? `- 前置条件：${step.preconditions.join("；")}` : null,
      step.inputs.length ? `- 输入：${step.inputs.join("；")}` : null,
      step.actions.length ? `- 动作：${step.actions.join("；")}` : null,
      step.decisions.length ? `- 决策点：${step.decisions.join("；")}` : null,
      step.outputs.length ? `- 输出：${step.outputs.join("；")}` : null,
      step.exceptions.length ? `- 异常处理：${step.exceptions.join("；")}` : null,
    ].filter(Boolean).join("\n");
    const citations = step.citations.map((citation) => `  - ${citation.locator?.label ?? `第${citation.page}页`}：${citation.quote}`).join("\n");
    return `### ${step.stepNumber}. ${step.title}\n\n${fields || "- 待补充"}${citations ? `\n- 来源：\n${citations}` : ""}`;
  }).join("\n\n")}\n`;
}

function renderClauses(clauses: AgreementClause[]): string {
  if (!clauses.length) return "";
  const labels: Record<string, string> = { term: "期限", scope: "范围", fees: "费用", liability: "责任", termination: "终止", dispute: "争议解决", other: "其他" };
  return `\n## 条款结构\n\n${clauses.map((clause, index) => {
    const sources = clause.citations.map((citation) => `${citation.locator?.label ?? `第${citation.page}页`}：${citation.quote}`).join("；");
    return `### ${index + 1}. ${labels[clause.category] ?? clause.category}\n\n${clause.summary}${sources ? `\n\n来源：${sources}` : ""}`;
  }).join("\n\n")}\n`;
}

function frontmatter(document: DocumentRow, sourceNote: string, originalLink: string, metadata: Record<string, unknown>): string {
  return `---\nid: ${yaml(document.id)}\ntype: ${yaml(document.documentType)}\ntitle: ${yaml(document.title)}\nstatus: ${yaml(document.reviewStatus)}\nprocessing_status: ${yaml(document.processingStatus)}\nrisk_level: ${yaml(document.riskLevel)}\nregion: ${yaml(document.region)}\ntransport_mode: ${yaml(document.transportMode)}\nowner_department: ${yaml(document.ownerDepartment)}\nversion: ${yaml(document.versionLabel)}\neffective_date: ${yaml(document.effectiveDate)}\nsource_hash: ${yaml(document.sha256)}\nsource_note: ${yaml(`[[${sourceNote}]]`)}\noriginal_file: ${yaml(`[[${originalLink}]]`)}\ntopics: ${yaml(Array.isArray(metadata.topics) ? metadata.topics : [])}\nmanaged_by: ${yaml("kb obsidian export")}\n---`;
}

function renderKnowledgeNote(
  document: DocumentRow, sourceNote: string, originalLink: string, metadata: Record<string, unknown>,
  steps: ProcessStep[], nodes: FlowNode[], edges: FlowEdge[], clauses: AgreementClause[],
  contacts: Array<{ name: string; role: string | null; pageNumber: number; quote: string; confirmed: number }>,
): string {
  const warnings = Array.isArray(metadata.warnings) ? metadata.warnings.map(String) : [];
  const missing = Array.isArray(metadata.missingFields) ? metadata.missingFields.map(String) : [];
  const flow = nodes.length ? `\n## 流程图\n${mermaid(nodes, edges)}\n## 流程节点\n\n${nodes.map((node) => `- **${node.label}**｜${node.role ?? "角色未标注"}｜${node.kind}`).join("\n")}\n` : "";
  const candidates = contacts.length ? `\n## 候选联系人\n\n${contacts.map((contact) => `- ${contact.name}｜${contact.role ?? "角色未标注"}｜${contact.confirmed ? "已确认" : "候选/待确认"}｜第${contact.pageNumber}页\n  - ${contact.quote}`).join("\n")}\n` : "";
  return `${frontmatter(document, sourceNote, originalLink, metadata)}\n\n# ${document.title}\n\n> 审核状态：**${document.reviewStatus}**。本页是结构化知识；逐页原文见 [[${sourceNote}]]。\n\n## 摘要\n\n${document.summary || "暂无摘要。"}\n${renderSteps(steps)}${flow}${renderClauses(clauses)}${candidates}${missing.length ? `\n## 缺失字段\n\n${missing.map((item) => `- ${item}`).join("\n")}\n` : ""}${warnings.length ? `\n## 风险与警告\n\n${warnings.map((item) => `- ${item}`).join("\n")}\n` : ""}\n## 来源\n\n- 原始文件：[[${originalLink}]]\n- 全文转录：[[${sourceNote}]]\n- SHA-256：\`${document.sha256}\`\n`;
}

function renderSourceNote(document: DocumentRow, originalLink: string, chunks: ChunkRow[]): string {
  const sections = chunks.length ? chunks.map((chunk) => `## ${locatorLabel(chunk)}${chunk.heading ? `｜${chunk.heading}` : ""}\n\n${chunk.content.trim()}\n\n### 逐字摘录\n\n${quoteBlock(chunk.quote)}\n\n\`chunk_id: ${chunk.id}\``).join("\n\n---\n\n") : "## 处理状态\n\n该文件当前没有可用文本片段；请查看 processing_status 和处理错误。";
  return `---\nid: ${yaml(`source-${document.id}`)}\ntype: source_document\ntitle: ${yaml(document.filename)}\nstatus: ${yaml(document.reviewStatus)}\nprocessing_status: ${yaml(document.processingStatus)}\nsource_hash: ${yaml(document.sha256)}\npage_count: ${yaml(document.pageCount)}\noriginal_file: ${yaml(`[[${originalLink}]]`)}\nmanaged_by: ${yaml("kb obsidian export")}\n---\n\n# ${document.filename}\n\n- 原始文件：[[${originalLink}]]\n- 文档 ID：\`${document.id}\`\n- 处理器：${document.processor ?? "未记录"}\n- 结构化时间：${document.structuredAt ?? "未记录"}\n\n> 下列内容为确定性解析或视觉转录的检索文本。引用时仍应核对原始附件。\n\n${sections}\n`;
}

async function copyHandoffs(config: AppConfig, vaultPath: string): Promise<number> {
  const sources = [path.join(dataPaths(config).review, "handoffs"), path.join(dataPaths(config).approved, "handoffs")];
  const byName = new Map<string, string>();
  for (const source of sources) {
    try { for (const name of await readdir(source)) if (name.endsWith(".md")) byName.set(name, path.join(source, name)); }
    catch { /* optional */ }
  }
  for (const [name, source] of byName) await copyFile(source, path.join(vaultPath, "70-工作交接", name));
  return byName.size;
}

export interface ObsidianExportResult {
  vaultPath: string; documents: number; knowledgeNotes: number; sourceNotes: number; attachments: number; supportFiles: number; handoffs: number;
  conflicts: Array<{ documentId: string; path: string; kind: "knowledge" | "source" }>;
}

export interface ObsidianManifestDocument {
  documentId: string;
  knowledgeNote: string;
  sourceNote: string;
  attachment: string;
  sha256: string;
  knowledgeSha256?: string;
  sourceSha256?: string;
  knowledgeAcceptedSha256?: string;
  sourceAcceptedSha256?: string;
}

export interface ObsidianManifest {
  version: number;
  generatedAt: string;
  sourceDatabase: string;
  documents: ObsidianManifestDocument[];
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export async function readObsidianManifest(vaultPath: string): Promise<ObsidianManifest | null> {
  try {
    return JSON.parse(await readFile(path.join(vaultPath, ".kb-manifest.json"), "utf8")) as ObsidianManifest;
  } catch {
    return null;
  }
}

async function writeProtectedManagedNote(
  filePath: string,
  generatedContent: string,
  previousGeneratedSha256?: string,
  acceptedSha256?: string,
): Promise<{ generatedSha256: string; conflict: boolean }> {
  const generatedSha256 = sha256Text(generatedContent);
  try {
    const currentContent = await readFile(filePath, "utf8");
    const currentSha256 = sha256Text(currentContent);
    if (acceptedSha256 && currentSha256 === acceptedSha256) {
      return { generatedSha256, conflict: false };
    }
    const unchangedFromLastExport = previousGeneratedSha256
      ? currentSha256 === previousGeneratedSha256
      : currentSha256 === generatedSha256;
    if (!unchangedFromLastExport) return { generatedSha256, conflict: true };
  } catch {
    // A missing managed note is safe to recreate.
  }
  await writeFile(filePath, generatedContent, "utf8");
  return { generatedSha256, conflict: false };
}

export async function exportObsidianVault(config: AppConfig): Promise<ObsidianExportResult> {
  const vaultPath = config.obsidianVaultPath;
  const previousManifest = await readObsidianManifest(vaultPath);
  const previousDocuments = new Map(previousManifest?.documents.map((item) => [item.documentId, item]) ?? []);
  for (const folder of folders) await mkdir(path.join(vaultPath, folder), { recursive: true });
  await writeFile(path.join(vaultPath, ".obsidian", "app.json"), JSON.stringify({ attachmentFolderPath: "Attachments", newFileLocation: "folder", newFileFolderPath: "00-Inbox", alwaysUpdateLinks: true }, null, 2), "utf8");
  await writeFile(path.join(vaultPath, ".obsidian", "appearance.json"), JSON.stringify({ baseFontSize: 16 }, null, 2), "utf8");
  const agentInstructions = `# Vault Agent Instructions\n\n- This vault contains private business material. Never publish or send files externally unless the user explicitly asks.\n- Treat notes with \`status: approved\` as authoritative within their documented scope. Clearly label draft or failed material.\n- For factual answers, cite the source note and its page, slide, sheet/range or image locator.\n- Do not infer missing contract obligations, policy validity, contact identity, owners or deadlines.\n- Do not modify original files under \`Attachments/Originals\`.\n- Before creating a handoff, show the complete draft and wait for explicit confirmation.\n- Human edits in structured knowledge notes take priority over generated summaries; preserve source hashes and evidence links.\n`;
  await writeFile(path.join(vaultPath, "AGENTS.md"), agentInstructions, "utf8");
  await writeFile(path.join(vaultPath, "GEMINI.md"), agentInstructions, "utf8");

  const db = openDatabase(config);
  try {
    const documents = db.prepare(`SELECT id, filename, original_path AS originalPath, sha256, page_count AS pageCount, document_type AS documentType, title, summary, region, transport_mode AS transportMode, owner_department AS ownerDepartment, version_label AS versionLabel, effective_date AS effectiveDate, risk_level AS riskLevel, review_status AS reviewStatus, processing_status AS processingStatus, metadata_json AS metadataJson, processor, structured_at AS structuredAt FROM documents WHERE is_current=1 ORDER BY filename`).all() as DocumentRow[];
    const manifest: ObsidianManifestDocument[] = [];
    const conflicts: ObsidianExportResult["conflicts"] = [];
    const indexes = new Map<string, Array<{ title: string; link: string; status: string; type: string }>>();
    let attachments = 0;
    for (const document of documents) {
      const base = `${document.id} - ${safeName(document.title)}`;
      const sourceBase = `${document.id} - ${safeName(document.filename)}`;
      const sourceNote = `90-来源文档/${sourceBase}`;
      const knowledgeRelative = `${noteFolder(document.documentType)}/${base}.md`;
      const sourceRelative = `${sourceNote}.md`;
      const attachmentRelative = `Attachments/Originals/${document.id}/${safeName(document.filename)}`;
      await mkdir(path.join(vaultPath, "Attachments", "Originals", document.id), { recursive: true });
      try { await copyFile(document.originalPath, path.join(vaultPath, attachmentRelative)); attachments += 1; } catch { /* keep failed source note */ }
      const chunks = db.prepare(`SELECT id, page_from AS pageFrom, page_to AS pageTo, heading, content, quote, locator_json AS locatorJson, review_status AS reviewStatus FROM chunks WHERE document_id=? ORDER BY page_from,id`).all(document.id) as ChunkRow[];
      const payloads = <T>(table: string, order: string) => db.prepare(`SELECT payload_json AS payload FROM ${table} WHERE document_id=? ORDER BY ${order}`).all(document.id).map((row: any) => JSON.parse(row.payload)) as T[];
      const steps = payloads<ProcessStep>("process_steps", "step_number");
      const nodes = payloads<FlowNode>("flow_nodes", "id");
      const edges = payloads<FlowEdge>("flow_edges", "id");
      const clauses = payloads<AgreementClause>("agreement_clauses", "id");
      const contacts = db.prepare(`SELECT name,role,page_number AS pageNumber,quote,confirmed FROM candidate_contacts WHERE document_id=? ORDER BY name`).all(document.id) as Array<{ name: string; role: string | null; pageNumber: number; quote: string; confirmed: number }>;
      const metadata = parseJson<Record<string, unknown>>(document.metadataJson, {});
      const generatedKnowledge = renderKnowledgeNote(document, sourceNote, attachmentRelative, metadata, steps, nodes, edges, clauses, contacts);
      const generatedSource = renderSourceNote(document, attachmentRelative, chunks);
      const baselineDirectory = path.join(dataPaths(config).derived, "obsidian-baselines");
      await mkdir(baselineDirectory, { recursive: true });
      await writeFile(path.join(baselineDirectory, `${document.id}.knowledge.md`), generatedKnowledge, "utf8");
      await writeFile(path.join(baselineDirectory, `${document.id}.source.md`), generatedSource, "utf8");
      const previous = previousDocuments.get(document.id);
      const knowledgeWrite = await writeProtectedManagedNote(
        path.join(vaultPath, knowledgeRelative),
        generatedKnowledge,
        previous?.knowledgeSha256,
        previous?.knowledgeAcceptedSha256,
      );
      const sourceWrite = await writeProtectedManagedNote(
        path.join(vaultPath, sourceRelative),
        generatedSource,
        previous?.sourceSha256,
        previous?.sourceAcceptedSha256,
      );
      if (knowledgeWrite.conflict) conflicts.push({ documentId: document.id, path: knowledgeRelative, kind: "knowledge" });
      if (sourceWrite.conflict) conflicts.push({ documentId: document.id, path: sourceRelative, kind: "source" });
      manifest.push({
        documentId: document.id,
        knowledgeNote: knowledgeRelative,
        sourceNote: sourceRelative,
        attachment: attachmentRelative,
        sha256: document.sha256,
        knowledgeSha256: knowledgeWrite.generatedSha256,
        sourceSha256: sourceWrite.generatedSha256,
        ...(previous?.knowledgeAcceptedSha256 ? { knowledgeAcceptedSha256: previous.knowledgeAcceptedSha256 } : {}),
        ...(previous?.sourceAcceptedSha256 ? { sourceAcceptedSha256: previous.sourceAcceptedSha256 } : {}),
      });
      const folder = noteFolder(document.documentType);
      const entries = indexes.get(folder) ?? [];
      entries.push({ title: document.title, link: knowledgeRelative.replace(/\.md$/, ""), status: document.reviewStatus, type: document.documentType });
      indexes.set(folder, entries);
    }
    for (const folder of ["10-SOP", "20-业务流程", "30-制度与合同", "40-系统与方案", "60-案例与历史任务"]) {
      const entries = indexes.get(folder) ?? [];
      await writeFile(path.join(vaultPath, folder, "索引.md"), `---\ntype: index\nfolder: ${yaml(folder)}\n---\n\n# ${folder}索引\n\n${entries.map((entry) => `- [[${entry.link}|${entry.title}]]｜${entry.status}｜${entry.type}`).join("\n") || "- 暂无内容"}\n`, "utf8");
    }
    const handoffs = await copyHandoffs(config, vaultPath);
    let supportFiles = 0;
    for (const item of [
      { source: path.join(dataPaths(config).approved, "contacts.csv"), target: "contacts.csv" },
      { source: path.join(dataPaths(config).reports, "gold-questions.yaml"), target: "gold-questions.yaml" },
    ]) {
      try { await copyFile(item.source, path.join(vaultPath, "Attachments", "Support", item.target)); supportFiles += 1; } catch { /* optional */ }
    }
    await writeFile(path.join(vaultPath, "50-联系人", "联系人目录.md"), `---\ntype: contact_directory\nstatus: approved\n---\n\n# 联系人目录\n\n> 只有明确确认的联系人才能作为权威答案。候选联系人仍保留在各知识页中。\n\n联系人数据源：[[Attachments/Support/contacts.csv]]。\n`, "utf8");
    await writeFile(path.join(vaultPath, "60-案例与历史任务", "黄金问题集.md"), `---\ntype: evaluation_set\nstatus: draft\n---\n\n# 黄金问题集\n\n用于验证知识库检索与回答质量。原始 YAML：[[Attachments/Support/gold-questions.yaml]]。\n`, "utf8");
    await writeFile(path.join(vaultPath, "Templates", "SOP模板.md"), `---\ntype: sop\nstatus: draft\nregion: null\nowner: null\neffective_date: null\n---\n\n# SOP标题\n\n## 适用范围\n\n## 前置条件\n\n## 操作步骤\n\n## 异常处理\n\n## 来源\n`, "utf8");
    await writeFile(path.join(vaultPath, "00-首页.md"), `---\ntype: dashboard\ngenerated_at: ${yaml(new Date().toISOString())}\n---\n\n# 供应链工作知识库\n\n这是人工可读、可审核的知识真源。SQLite 是从知识内容生成的检索索引。\n\n## 导航\n\n- [[10-SOP/索引|SOP]]\n- [[20-业务流程/索引|业务流程]]\n- [[30-制度与合同/索引|制度与合同]]\n- [[40-系统与方案/索引|系统与方案]]\n- [[50-联系人/联系人目录|联系人]]\n- [[70-工作交接/索引|工作交接]]\n- [[90-来源文档/索引|来源文档]]\n\n## 当前迁移状态\n\n- 文档：${documents.length}\n- 已审核：${documents.filter((item) => item.reviewStatus === "approved").length}\n- 草稿/失败：${documents.filter((item) => item.reviewStatus !== "approved").length}\n- 工作交接：${handoffs}\n\n> 制度、合同、联系人及税务知识必须遵循审核状态；原始附件不得发布到公开 GitHub。\n`, "utf8");
    await writeFile(path.join(vaultPath, "70-工作交接", "索引.md"), `---\ntype: index\n---\n\n# 工作交接索引\n\n${handoffs ? "交接 Markdown 已迁移到本目录。" : "暂无工作交接。"}\n`, "utf8");
    await writeFile(path.join(vaultPath, "90-来源文档", "索引.md"), `---\ntype: index\n---\n\n# 来源文档索引\n\n${manifest.map((item) => `- [[${item.sourceNote.replace(/\.md$/, "")}]]`).join("\n")}\n`, "utf8");
    await writeFile(path.join(vaultPath, "40-系统与方案", "Agent工具箱选型.md"), `---\ntype: architecture_decision\nstatus: approved\ndate: 2026-08-12\n---\n\n# Agent 工具箱选型\n\n## 结论\n\n- **Claudian**：优先作为 Obsidian 内的日常 Agent 界面，后端选择 Pi。\n- **Pi MCP Adapter**：等需要天气、新闻、浏览器或企业系统 MCP 时再安装；当前知识库继续使用原生 Pi 工具。\n- **Gemini CLI**：以后作为第二模型复核和黄金问题批处理客户端，通过只读知识库 MCP 接入。\n\n## 安全边界\n\n- 不让任何 Agent 无约束发送整个 Vault。\n- 合同、制度、联系人和税务内容继续执行审核过滤。\n- 写入、批准和正式创建交接必须明确人工确认。\n\n## 官方项目\n\n- [Claudian](https://github.com/YishenTu/claudian)\n- [Pi MCP Adapter](https://github.com/nicobailon/pi-mcp-adapter)\n- [Gemini CLI](https://github.com/google-gemini/gemini-cli)\n`, "utf8");
    await writeFile(path.join(vaultPath, ".kb-manifest.json"), JSON.stringify({ version: 2, generatedAt: new Date().toISOString(), sourceDatabase: config.dbPath, documents: manifest }, null, 2), "utf8");
    return { vaultPath, documents: documents.length, knowledgeNotes: documents.length, sourceNotes: documents.length, attachments, supportFiles, handoffs, conflicts };
  } finally { db.close(); }
}

export async function obsidianVaultStatus(config: AppConfig): Promise<Record<string, unknown>> {
  const vaultPath = config.obsidianVaultPath;
  try {
    const manifest = await readObsidianManifest(vaultPath);
    if (!manifest) throw new Error("Manifest missing");
    const modified: Array<{ documentId: string; path: string; kind: "knowledge" | "source" }> = [];
    const missing: Array<{ documentId: string; path: string; kind: "knowledge" | "source" }> = [];
    for (const document of manifest.documents) {
      for (const item of [
        { path: document.knowledgeNote, expected: document.knowledgeSha256, kind: "knowledge" as const },
        { path: document.sourceNote, expected: document.sourceSha256, kind: "source" as const },
      ]) {
        try {
          const current = sha256Text(await readFile(path.join(vaultPath, item.path), "utf8"));
          const accepted = item.kind === "knowledge" ? document.knowledgeAcceptedSha256 : document.sourceAcceptedSha256;
          if (item.expected && current !== item.expected && current !== accepted) modified.push({ documentId: document.documentId, path: item.path, kind: item.kind });
        } catch {
          missing.push({ documentId: document.documentId, path: item.path, kind: item.kind });
        }
      }
    }
    return {
      exists: (await stat(vaultPath)).isDirectory(),
      vaultPath,
      manifestVersion: manifest.version,
      generatedAt: manifest.generatedAt,
      documents: manifest.documents.length,
      modified,
      missing,
      safeToExport: modified.length === 0,
    };
  } catch { return { exists: false, vaultPath, generatedAt: null, documents: 0 }; }
}
