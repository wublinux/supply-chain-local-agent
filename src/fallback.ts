import path from "node:path";
import type { DocumentType, ExtractedPage, RiskLevel, StructuredDocument } from "./types.js";

function inferType(filename: string, text: string): DocumentType {
  const name = filename.toLowerCase();
  const opening = text.slice(0, 600).toLowerCase();
  if (/协议|協議|合同|agreement|contract|框架|框架/.test(name)) return "framework_agreement";
  if (/制度|规定|規定|管理办法|管理辦法|policy/.test(name)) return "company_policy";
  if (/流程图|链路图|flowchart|workflow diagram/.test(name)) return "flow_diagram";
  if (/手写|handwritten/.test(name)) return "handwritten_sop";
  if (/sop|操作流程|作业指导/.test(name)) return "sop";
  if (/笔记|notes?/.test(name)) return "notes";
  if (/^(?:[\s\S]{0,120})(?:管理规定|管理办法|公司制度)/.test(opening)) return "company_policy";
  return "other";
}

export function fallbackStructure(filename: string, pages: ExtractedPage[]): StructuredDocument {
  const fullText = pages.map((page) => page.text).join("\n");
  const documentType = inferType(filename, fullText);
  const riskLevel: RiskLevel = ["company_policy", "framework_agreement"].includes(documentType)
    ? "high"
    : ["sop", "flow_diagram", "handwritten_sop"].includes(documentType) ? "medium" : "low";
  return {
    title: path.parse(filename).name,
    documentType,
    summary: fullText.slice(0, 500).replace(/\s+/g, " ").trim(),
    topics: [],
    region: null,
    transportMode: null,
    ownerDepartment: null,
    versionLabel: null,
    effectiveDate: null,
    riskLevel,
    processSteps: [],
    flowNodes: [],
    flowEdges: [],
    agreementClauses: [],
    candidateContacts: [],
    missingFields: ["LLM结构化未执行"],
    warnings: ["当前条目由确定性回退生成，必须人工审核"],
  };
}
