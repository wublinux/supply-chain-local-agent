import type { AppConfig, SearchResult, SystemIssueDiagnosis } from "./types.js";
import { searchKnowledge } from "./search.js";

export interface SystemIssueInput {
  system: string;
  symptom: string;
  module?: string;
  transactionOrPage?: string;
  errorCode?: string;
  processStage?: string;
  topK?: number;
}

function optional(value: string | undefined): string | null {
  return value?.trim() || null;
}

function buildQueries(input: SystemIssueInput): string[] {
  const exact = [input.system, input.module, input.transactionOrPage, input.errorCode, input.symptom, input.processStage]
    .map((value) => value?.trim()).filter(Boolean).join(" ");
  const symptom = [input.system, input.module, input.symptom].map((value) => value?.trim()).filter(Boolean).join(" ");
  const stage = [input.system, input.processStage, "异常 排查 处理"].map((value) => value?.trim()).filter(Boolean).join(" ");
  return [...new Set([exact, symptom, stage].filter(Boolean))];
}

function normalizeSignal(value: string): string {
  return (value.toLocaleLowerCase("zh-CN").match(/[a-z0-9_\u3400-\u9fff]+/gu) ?? []).join("");
}

function signalGrams(value: string): Set<string> {
  const normalized = normalizeSignal(value);
  if (normalized.length < 2) return new Set(normalized ? [normalized] : []);
  return new Set(Array.from({ length: normalized.length - 1 }, (_, index) => normalized.slice(index, index + 2)));
}

function technicalIdentifiers(input: SystemIssueInput): string[] {
  const explicit = input.errorCode?.trim() ? [input.errorCode.trim()] : [];
  const detected = input.symptom.match(/\b(?=[A-Z0-9_./-]*[A-Z_./-])[A-Z0-9_./-]{4,}\b/gi) ?? [];
  return [...new Set([...explicit, ...detected].map((value) => value.toLocaleLowerCase()))];
}

function evidenceRelevance(input: SystemIssueInput, result: SearchResult): number {
  const body = normalizeSignal(`${result.title}\n${result.filename}\n${result.content}\n${result.quote}`);
  const symptom = normalizeSignal(input.symptom);
  if (!body || !symptom) return 0;

  const identifiers = technicalIdentifiers(input);
  if (identifiers.length > 0 && identifiers.some((identifier) => body.includes(normalizeSignal(identifier)))) return 1;
  if (input.errorCode?.trim()) return 0;
  if (symptom.length >= 4 && body.includes(symptom)) return 1;

  const queryGrams = signalGrams(input.symptom);
  if (queryGrams.size === 0) return 0;
  let matches = 0;
  for (const gram of queryGrams) if (body.includes(gram)) matches += 1;
  return matches / queryGrams.size;
}

function isPrimarySource(result: SearchResult): boolean {
  const label = result.sourceLocator?.label ?? "";
  return !label.startsWith("Obsidian ") || label.includes("90-来源文档/");
}

export async function diagnoseSystemIssue(config: AppConfig, input: SystemIssueInput): Promise<SystemIssueDiagnosis> {
  if (!input.system.trim()) throw new Error("system is required");
  if (!input.symptom.trim()) throw new Error("symptom is required");
  const topK = Math.min(Math.max(input.topK ?? 6, 1), 12);
  const searchedQueries = buildQueries(input);
  const batches = await Promise.all(searchedQueries.map((query) => searchKnowledge(config, query, {
    topK,
    filters: { reviewStatus: "approved" },
    rerank: false,
  })));
  const unique = new Map<string, SearchResult>();
  for (const result of batches.flat()) {
    const previous = unique.get(result.chunkId);
    if (!previous || result.score > previous.score) unique.set(result.chunkId, result);
  }
  const candidates = [...unique.values()].map((result) => ({ result, relevance: evidenceRelevance(input, result) }));
  const bestRelevance = Math.max(0, ...candidates.map((item) => item.relevance));
  const relevantCandidates = candidates
    .filter((item) => item.relevance >= 0.34 && item.relevance >= bestRelevance - 0.2);
  const evidencePool = relevantCandidates.some((item) => isPrimarySource(item.result))
    ? relevantCandidates.filter((item) => isPrimarySource(item.result))
    : relevantCandidates;
  const evidence = evidencePool
    .map((item) => item.result)
    .sort((left, right) => right.score - left.score)
    .slice(0, topK);
  const missingInformation = [
    !optional(input.errorCode) ? "完整报错代码或报错原文" : null,
    !optional(input.transactionOrPage) ? "SAP 事务码或 CRM 页面/菜单路径" : null,
    !optional(input.processStage) ? "故障发生的业务阶段及上一步操作" : null,
    "影响范围（单据数量、用户范围、首次发生时间）",
    "已尝试操作及结果（不得重复执行可能产生重复凭证的动作）",
  ].filter((value): value is string => Boolean(value));
  const designEvidenceOnly = evidence.length > 0
    && evidence.every((item) => /蓝图|方案/i.test(`${item.filename} ${item.title}`));
  return {
    system: input.system.trim(),
    module: optional(input.module),
    transactionOrPage: optional(input.transactionOrPage),
    errorCode: optional(input.errorCode),
    symptom: input.symptom.trim(),
    processStage: optional(input.processStage),
    searchedQueries,
    evidence,
    missingInformation,
    conclusion: evidence.length ? "evidence_found" : "insufficient_evidence",
    safetyNote: evidence.length
      ? `候选处理路径必须逐项核对引用来源；涉及过账、冲销、重推、开票或主数据修改时，不得仅凭相似故障自动执行。${designEvidenceOnly ? "当前证据全部来自蓝图或方案，只能证明设计规则，不等于生产环境已经上线；必须核对当前版本和实际配置。" : ""}`
      : "知识库暂无可靠依据。请保留报错截图、事务码/页面、单据号和时间，转交对应系统支持人员，禁止猜测性修改生产数据。",
  };
}
