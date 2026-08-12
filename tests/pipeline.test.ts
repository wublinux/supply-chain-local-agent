import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { buildInventory } from "../src/inventory.js";
import { ingestItems } from "../src/ingest.js";
import { loadConfig, dataPaths } from "../src/config.js";
import { ensureDataDirectories } from "../src/fs-utils.js";
import { KnowledgeBase } from "../src/knowledge.js";
import { pendingReviews, reviewDocument } from "../src/review.js";
import { openDatabase } from "../src/database.js";
import { selectAnswerSources } from "../src/answer.js";
import { applyOfflineStructure } from "../src/offline-structure.js";
import { exportObsidianVault, obsidianVaultStatus } from "../src/obsidian.js";
import { approveObsidianSyncReview, prepareObsidianSyncReviews, rebuildObsidianIndex, sourceLocatorFor } from "../src/obsidian-sync.js";
import { searchKnowledge } from "../src/search.js";
import type { SearchResult } from "../src/types.js";
import supplyChainHandoffExtension from "../extensions/supply-chain-kb.ts";
import { diagnoseSystemIssue } from "../src/troubleshooting.js";
import { searchVendorSupport } from "../src/vendor-support.js";
import { VesselTrackingService } from "../src/vessel.js";
import { AisStreamStore } from "../src/aisstream.js";
import { importNgaWorldPortIndex, portCatalogStatus } from "../src/ports.js";
import { buildSupplyChainMcpServer } from "../src/mcp-server.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function tempConfig() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "supply-kb-"));
  tempDirs.push(directory);
  const config = loadConfig({ dataDir: directory, dbPath: path.join(directory, "knowledge.sqlite") });
  ensureDataDirectories(config);
  return config;
}

async function createPdf(filePath: string, text: string) {
  const document = await PDFDocument.create();
  const page = document.addPage([595, 842]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  page.drawText(text, { x: 60, y: 760, size: 16, font });
  await writeFile(filePath, await document.save());
}

describe("local knowledge pipeline", () => {
  it("registers the complete Pi handoff surface", () => {
    const tools: string[] = [];
    const commands: string[] = [];
    const events: string[] = [];
    supplyChainHandoffExtension({
      on: (event: string) => { events.push(event); },
      registerTool: (tool: { name: string }) => { tools.push(tool.name); },
      registerCommand: (name: string) => { commands.push(name); },
    } as any);
    expect(tools).toEqual(["kb_search", "kb_get", "kb_status", "system_troubleshoot", "vendor_support_search", "vessel_lookup", "handoff_prepare", "create_handoff", "handoff_list", "handoff_get"]);
    expect(commands).toEqual(["handoff", "handoffs", "kb-status", "handoff-approve"]);
    expect(events).toContain("before_agent_start");
  });

  it("inventories duplicates by content hash", async () => {
    const config = await tempConfig();
    const inbox = dataPaths(config).inbox;
    await writeFile(path.join(inbox, "sop-a.md"), "# Sea booking SOP\nSubmit booking request.");
    await writeFile(path.join(inbox, "sop-copy.md"), "# Sea booking SOP\nSubmit booking request.");
    const items = await buildInventory(config, false);
    expect(items).toHaveLength(2);
    expect(items.filter((item) => item.duplicateOf)).toHaveLength(1);
  });

  it("renders and extracts PDF pages while preserving citations", async () => {
    const config = await tempConfig();
    const pdfPath = path.join(dataPaths(config).inbox, "sea-booking-sop.pdf");
    await createPdf(pdfPath, "Sea Booking SOP - Verify port, sailing date, and cutoff time.");
    const items = await buildInventory(config, false);
    expect(items[0]?.pageCount).toBe(1);
    const [result] = await ingestItems(config, items);
    expect(result?.status).toBe("needs_llm");
    const db = openDatabase(config);
    const page = db.prepare("SELECT page_number AS pageNumber, text, image_path AS imagePath FROM pages").get() as any;
    const chunk = db.prepare("SELECT page_from AS pageFrom, quote FROM chunks").get() as any;
    db.close();
    expect(page.pageNumber).toBe(1);
    expect(page.text).toContain("Sea Booking SOP");
    expect(page.imagePath).toMatch(/page-1\.png$/);
    expect(chunk.pageFrom).toBe(1);
    expect(chunk.quote).toContain("cutoff time");
  });

  it("is idempotent and retains new versions", async () => {
    const config = await tempConfig();
    const filePath = path.join(dataPaths(config).inbox, "出口SOP.md");
    await writeFile(filePath, "# 出口SOP\n第一版：核对订单。");
    let items = await buildInventory(config, false);
    const [first] = await ingestItems(config, items);
    expect(first?.status).toBe("needs_llm");
    expect((await ingestItems(config, items))[0]?.status).toBe("skipped");

    await writeFile(filePath, "# 出口SOP\n第二版：核对订单和截关时间。");
    items = await buildInventory(config, false);
    const [second] = await ingestItems(config, items);
    expect(second?.documentId).not.toBe(first?.documentId);
    const db = openDatabase(config);
    const versions = db.prepare("SELECT version, is_current AS current FROM documents ORDER BY version").all() as any[];
    db.close();
    expect(versions).toEqual([{ version: 1, current: 0 }, { version: 2, current: 1 }]);
  });

  it("propagates human approval to chunks and approved snapshots", async () => {
    const config = await tempConfig();
    await writeFile(path.join(dataPaths(config).inbox, "普通笔记.md"), "# 普通笔记\n海运订舱需要记录截关时间。");
    const [ingested] = await ingestItems(config, await buildInventory(config, false));
    expect(pendingReviews(config)).toHaveLength(1);
    await reviewDocument(config, ingested!.documentId!, "approved", "人工核对完成");
    const kb = new KnowledgeBase(config);
    expect(kb.status().approvedDocuments).toBe(1);
    const db = openDatabase(config);
    const row = db.prepare("SELECT review_status AS status FROM chunks LIMIT 1").get() as any;
    db.close();
    expect(row.status).toBe("approved");
  });

  it("excludes unapproved high-risk sources from answers", () => {
    const base: SearchResult = {
      chunkId: "c1", documentId: "d1", filename: "协议.pdf", title: "协议",
      documentType: "framework_agreement", riskLevel: "high", reviewStatus: "draft",
      pageFrom: 1, pageTo: 1, content: "draft", quote: "draft", score: 1,
    };
    const safe = { ...base, chunkId: "c2", documentId: "d2", filename: "笔记.md", documentType: "notes" as const, riskLevel: "low" as const };
    expect(selectAnswerSources([base, safe])).toEqual([safe]);
  });

  it("records damaged PDFs as explicit failures", async () => {
    const config = await tempConfig();
    await mkdir(dataPaths(config).inbox, { recursive: true });
    await writeFile(path.join(dataPaths(config).inbox, "damaged.pdf"), "not a pdf");
    const items = await buildInventory(config, false);
    const [result] = await ingestItems(config, items);
    expect(result?.status).toBe("failed");
    expect(new KnowledgeBase(config).status().errors).toBe(1);
  });

  it("imports Codex drafts only after hash, locator and verbatim-quote validation", async () => {
    const config = await tempConfig();
    await writeFile(path.join(dataPaths(config).inbox, "交接SOP.md"), "# 交接SOP\n第一步核对订单。\n第二步记录异常。");
    const [ingested] = await ingestItems(config, await buildInventory(config, false));
    const db = openDatabase(config);
    const document = db.prepare("SELECT id, sha256 FROM documents LIMIT 1").get() as { id: string; sha256: string };
    db.close();
    const packagePath = path.join(config.dataDir, "codex-structure.json");
    const packageData = {
      documentId: document.id, processor: "codex_bootstrap", processedAt: new Date().toISOString(), sourceSha256: document.sha256,
      pageUpdates: [{ pageNumber: 1, locator: { kind: "text", page: 1, label: "第1页" } }],
      structured: {
        title: "交接SOP", documentType: "sop", summary: "待审核交接步骤", topics: ["交接"], region: null, transportMode: null,
        ownerDepartment: null, versionLabel: null, effectiveDate: null, riskLevel: "medium",
        processSteps: [{ stepNumber: 1, title: "核对订单", role: null, preconditions: [], inputs: [], actions: ["第一步核对订单。"], decisions: [], outputs: [], exceptions: [], citations: [{ page: 1, quote: "第一步核对订单。", locator: { kind: "text", page: 1, label: "第1页" } }] }],
        flowNodes: [], flowEdges: [], agreementClauses: [], candidateContacts: [], missingFields: [], warnings: ["未审核"],
      },
    };
    await writeFile(packagePath, JSON.stringify(packageData));
    await expect(applyOfflineStructure(config, packagePath)).resolves.toMatchObject({ documentId: ingested!.documentId, reviewStatus: "draft" });
    const verified = openDatabase(config);
    expect(verified.prepare("SELECT processing_status AS status, processor FROM documents LIMIT 1").get()).toEqual({ status: "ready", processor: "codex_bootstrap" });
    verified.close();

    packageData.structured.processSteps[0]!.citations[0]!.quote = "原文中不存在的步骤";
    await writeFile(packagePath, JSON.stringify(packageData));
    await expect(applyOfflineStructure(config, packagePath)).rejects.toThrow("quote is not verbatim");
  });

  it("creates a cited handoff draft and requires explicit approval for the snapshot", async () => {
    const config = await tempConfig();
    await writeFile(path.join(dataPaths(config).inbox, "月结SOP.md"), "# 月结SOP\n核对发票、订单和应收金额。");
    const [ingested] = await ingestItems(config, await buildInventory(config, false));
    await reviewDocument(config, ingested!.documentId!, "approved", "测试审核");
    const kb = new KnowledgeBase(config);
    const [source] = await kb.search("核对发票订单", { filters: { reviewStatus: "approved" }, rerank: false });
    expect(source).toBeDefined();
    const created = await kb.createHandoffDraft({
      title: "月结工作交接", objective: "完成本月结账", currentStatus: "已完成初步核对",
      completed: [{ text: "核对发票和订单", owner: null, dueDate: null, nextAction: null, sourceChunkIds: [source!.chunkId] }],
      pending: [{ text: "确认应收金额", owner: null, dueDate: null, nextAction: "复核差异", sourceChunkIds: [source!.chunkId] }],
      risks: [{ description: "金额可能存在差异", severity: "medium", mitigation: "逐笔复核", owner: null, sourceChunkIds: [] }],
      decisions: [], contacts: [{ name: "待确认人员", role: null, confirmed: false, notes: null }], sourceChunkIds: [],
    });
    expect(created.record.status).toBe("draft");
    expect(await readFile(created.markdownPath, "utf8")).toContain(`[S1] ${source!.filename}`);
    expect((await kb.listHandoffs())[0]?.status).toBe("draft");
    const approved = await kb.approveHandoff(created.record.id, "接收人确认");
    expect(approved.record.status).toBe("approved");
    const approvedCopy = path.join(dataPaths(config).approved, "handoffs", `${created.record.id}.json`);
    expect(JSON.parse(await readFile(approvedCopy, "utf8")).status).toBe("approved");
  });

  it("rejects unconfirmed contacts that are claimed as confirmed", async () => {
    const config = await tempConfig();
    const kb = new KnowledgeBase(config);
    await expect(kb.createHandoffDraft({
      title: "联系人校验", objective: null, currentStatus: "待交接",
      completed: [], pending: [{ text: "联系负责人", owner: null, dueDate: null, nextAction: null, sourceChunkIds: [] }],
      risks: [], decisions: [], contacts: [{ name: "未入目录人员", role: null, confirmed: true, notes: null }], sourceChunkIds: [],
    })).rejects.toThrow("absent from approved/contacts.csv");
  });

  it("exports approved knowledge, source text and original attachments to an Obsidian vault", async () => {
    const config = await tempConfig();
    await writeFile(path.join(dataPaths(config).inbox, "月结SOP.md"), "# 月结SOP\n核对发票、订单和应收金额。");
    const [ingested] = await ingestItems(config, await buildInventory(config, false));
    await reviewDocument(config, ingested!.documentId!, "approved", "测试审核");
    const result = await exportObsidianVault(config);
    expect(result).toMatchObject({ documents: 1, knowledgeNotes: 1, sourceNotes: 1, attachments: 1 });
    expect(await obsidianVaultStatus(config)).toMatchObject({ exists: true, documents: 1 });
    const manifest = JSON.parse(await readFile(path.join(config.obsidianVaultPath, ".kb-manifest.json"), "utf8"));
    const knowledge = await readFile(path.join(config.obsidianVaultPath, manifest.documents[0].knowledgeNote), "utf8");
    const source = await readFile(path.join(config.obsidianVaultPath, manifest.documents[0].sourceNote), "utf8");
    expect(knowledge).toContain("status: \"approved\"");
    expect(knowledge).toContain("[[90-来源文档/");
    expect(source).toContain("核对发票、订单和应收金额");
    await rebuildObsidianIndex(config);
    const db = openDatabase(config);
    const indexedSource = db.prepare("SELECT filename, locator_json AS locatorJson FROM obsidian_note_chunks WHERE note_kind = 'source'").get() as { filename: string; locatorJson: string };
    db.close();
    expect(indexedSource.filename).toBe("月结SOP.md");
    expect(JSON.parse(indexedSource.locatorJson)).toMatchObject({ kind: "text", label: expect.stringContaining("Obsidian") });
  });

  it("preserves page, hidden slide and worksheet locators in the Obsidian index", () => {
    const base = {
      documentId: "doc", knowledgeNote: "知识/doc.md", sourceNote: "来源/doc.md",
      attachment: "附件/doc.pdf", sha256: "abc",
    };
    expect(sourceLocatorFor(base, "source", "第12页｜条款")).toMatchObject({ kind: "pdf", page: 12 });
    expect(sourceLocatorFor({ ...base, attachment: "附件/doc.pptx" }, "source", "幻灯片7（隐藏）｜流程")).toMatchObject({ kind: "pptx", slide: 7, hidden: true });
    expect(sourceLocatorFor({ ...base, attachment: "附件/doc.xlsx" }, "source", "审批表!A1:V56｜Sheet: 审批表")).toMatchObject({ kind: "xlsx", sheet: "审批表", range: "A1:V56" });
  });

  it("detects and preserves human edits in managed Obsidian knowledge notes", async () => {
    const config = await tempConfig();
    await writeFile(path.join(dataPaths(config).inbox, "人工修订SOP.md"), "# SOP\n先核对订单。");
    await ingestItems(config, await buildInventory(config, false));
    await exportObsidianVault(config);
    const manifest = JSON.parse(await readFile(path.join(config.obsidianVaultPath, ".kb-manifest.json"), "utf8"));
    const notePath = path.join(config.obsidianVaultPath, manifest.documents[0].knowledgeNote);
    const edited = `${await readFile(notePath, "utf8")}\n\n## 人工补充\n\n不得覆盖。\n`;
    await writeFile(notePath, edited, "utf8");

    const status = await obsidianVaultStatus(config);
    expect(status).toMatchObject({ safeToExport: false });
    expect((status.modified as unknown[])).toHaveLength(1);

    const exported = await exportObsidianVault(config);
    expect(exported.conflicts).toEqual([
      expect.objectContaining({ path: manifest.documents[0].knowledgeNote, kind: "knowledge" }),
    ]);
    expect(await readFile(notePath, "utf8")).toBe(edited);
  });

  it("requires review before an Obsidian edit becomes approved searchable knowledge", async () => {
    const config = await tempConfig();
    await writeFile(path.join(dataPaths(config).inbox, "仓库SOP.md"), "# 仓库SOP\n核对序列号。");
    const [ingested] = await ingestItems(config, await buildInventory(config, false));
    await reviewDocument(config, ingested!.documentId!, "approved", "测试审核");
    await exportObsidianVault(config);
    const manifest = JSON.parse(await readFile(path.join(config.obsidianVaultPath, ".kb-manifest.json"), "utf8"));
    const notePath = path.join(config.obsidianVaultPath, manifest.documents[0].knowledgeNote);
    await writeFile(notePath, `${await readFile(notePath, "utf8")}\n\n## 人工经验\n\n蓝色标签为二次复核标记。\n`, "utf8");

    const prepared = await prepareObsidianSyncReviews(config);
    expect(prepared.created).toBe(1);
    const before = await rebuildObsidianIndex(config);
    expect(before.unreviewedModifiedNotes).toBe(1);
    const unapprovedResults = await searchKnowledge(config, "蓝色标签", { filters: { reviewStatus: "approved" }, rerank: false });
    expect(unapprovedResults.some((item) => item.content.includes("蓝色标签"))).toBe(false);

    await approveObsidianSyncReview(config, prepared.reviews[0]!.id, "人工确认");
    const results = await searchKnowledge(config, "蓝色标签", { filters: { reviewStatus: "approved" }, rerank: false });
    expect(results[0]).toMatchObject({ documentId: ingested!.documentId, reviewStatus: "approved" });
    expect(results[0]!.sourceLocator?.label).toContain("Obsidian");
    expect(await obsidianVaultStatus(config)).toMatchObject({ safeToExport: true });
    expect((await exportObsidianVault(config)).conflicts).toHaveLength(0);
    expect(await readFile(notePath, "utf8")).toContain("蓝色标签");
  });

  it("builds an evidence-backed SAP/CRM troubleshooting packet", async () => {
    const config = await tempConfig();
    await writeFile(path.join(dataPaths(config).inbox, "CRM故障.md"), "# CRM 故障\n有车号但没有发票时，先在 CRM+ 交货验收单香港视图检查收入凭证号。没有收入凭证号时核对签署状态。");
    const [ingested] = await ingestItems(config, await buildInventory(config, false));
    await reviewDocument(config, ingested!.documentId!, "approved", "测试审核");
    const diagnosis = await diagnoseSystemIssue(config, { system: "CRM+", symptom: "有车号但没有发票", processStage: "香港月结" });
    expect(diagnosis.conclusion).toBe("evidence_found");
    expect(diagnosis.evidence[0]).toMatchObject({ reviewStatus: "approved" });
    expect(diagnosis.safetyNote).toContain("不得");
  });

  it("rejects unrelated SAP/CRM process material as fault evidence", async () => {
    const config = await tempConfig();
    await writeFile(path.join(dataPaths(config).inbox, "CRM架构.md"), "# CRM 系统架构\nCRM 用于客户、订单和交付流程管理，并与 SAP 集成。");
    const [ingested] = await ingestItems(config, await buildInventory(config, false));
    await reviewDocument(config, ingested!.documentId!, "approved", "测试审核");

    const mfa = await diagnoseSystemIssue(config, {
      system: "CRM+",
      symptom: "登录时多因素认证失败，无法收到验证码",
      processStage: "用户登录",
    });
    expect(mfa.conclusion).toBe("insufficient_evidence");
    expect(mfa.evidence).toEqual([]);

    const shortDump = await diagnoseSystemIssue(config, {
      system: "SAP",
      symptom: "ST22 TSV_TNEW_PAGE_ALLOC_FAILED HANA 内存不足导致短转储",
      errorCode: "TSV_TNEW_PAGE_ALLOC_FAILED",
      processStage: "ABAP 运行时",
    });
    expect(shortDump.conclusion).toBe("insufficient_evidence");
    expect(shortDump.evidence).toEqual([]);
  });

  it("marks blueprint-only system guidance as unverified in production", async () => {
    const config = await tempConfig();
    await writeFile(path.join(dataPaths(config).inbox, "CRM销售蓝图.md"), "# CRM 销售蓝图\n发车申请无法提交时，设计规则要求检查信用余额、客户黑名单和首付款匹配。");
    const [ingested] = await ingestItems(config, await buildInventory(config, false));
    await reviewDocument(config, ingested!.documentId!, "approved", "测试审核");
    const diagnosis = await diagnoseSystemIssue(config, {
      system: "CRM+", symptom: "发车申请无法提交", processStage: "整机发车申请",
    });
    expect(diagnosis.conclusion).toBe("evidence_found");
    expect(diagnosis.safetyNote).toContain("不等于生产环境已经上线");
  });

  it("normalizes and persistently caches VesselFinder MMSI and port-call responses", async () => {
    const config = await tempConfig();
    const now = new Date("2026-08-13T12:00:00.000Z");
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname.endsWith("/vessels")) return new Response(JSON.stringify([{
        AIS: { MMSI: 477123456, TIMESTAMP: "2026-08-13 11:30:00 UTC", LATITUDE: 22.3, LONGITUDE: 114.2, SPEED: 0, COURSE: 90, HEADING: 511, NAVSTAT: 5, IMO: 9876543, NAME: "TEST SHIP", CALLSIGN: "VRTEST", DESTINATION: "HONG KONG", LOCODE: "HKHKG", ETA: "2026-08-13 10:00:00" },
        VOYAGE: { LOCODE: "CNSHA", DEPARTURE: "2026-08-10 08:00:00 UTC", LASTPORT: "Shanghai", LASTCOUNTRY: "China" },
      }]), { status: 200, headers: { "x-api-credit-cost": "2" } });
      return new Response(JSON.stringify([
        { PORTCALL: { MMSI: 477123456, EVENT: "ARRIVAL", TIMESTAMP: "2026-08-12 06:00:00 UTC", PORT: "Hong Kong", COUNTRY: "Hong Kong", LOCODE: "HKHKG" } },
        { PORTCALL: { MMSI: 477123456, EVENT: "DEPARTURE", TIMESTAMP: "2026-08-10 08:00:00 UTC", PORT: "Shanghai", COUNTRY: "China", LOCODE: "CNSHA" } },
      ]), { status: 200 });
    }) as typeof fetch;
    const service = new VesselTrackingService({ ...config, vesselDataProvider: "vesselfinder", vesselFinderApiKey: "test-key" }, fakeFetch, () => now);
    const first = await service.lookup("477123456");
    expect(first).toMatchObject({ provider: "vesselfinder", cacheHit: false, current: { navigationStatus: "靠泊", headingDegrees: null }, latestArrival: { port: "Hong Kong" } });
    expect(first.summaryZh).toContain("1.3天前");
    const second = await service.lookup("477123456");
    expect(second.cacheHit).toBe(true);
    expect(calls).toEqual(["/vessels", "/portcalls"]);
  });

  it("uses locally collected free AISStream data before a paid fallback", async () => {
    const config = await tempConfig();
    const hybrid = { ...config, vesselDataProvider: "hybrid" as const, aisStreamMaxAgeMinutes: 30 };
    const store = new AisStreamStore(hybrid);
    store.addWatch("477123456", "测试船");
    store.ingest({
      MessageType: "PositionReport",
      Metadata: { MMSI: 477123456, ShipName: "FREE SHIP", time_utc: "2026-08-13 11:55:00 +0000 UTC" },
      Message: { PositionReport: { UserID: 477123456, Latitude: 22.31, Longitude: 114.21, Sog: 12.3, Cog: 120, TrueHeading: 121, NavigationalStatus: 0 } },
    }, new Date("2026-08-13T11:55:00Z"));
    const snapshot = await new VesselTrackingService(hybrid, (() => { throw new Error("paid fallback must not be called"); }) as typeof fetch, () => new Date("2026-08-13T12:00:00Z")).lookup("477123456");
    expect(snapshot).toMatchObject({ provider: "aisstream", cacheHit: true, vessel: { name: "FREE SHIP" }, current: { navigationStatus: "航行中（主机推进）", ageMinutes: 5 } });
    expect(snapshot.warnings[0]).toContain("PortCalls");
  });

  it("normalizes free Digitraffic AIS and Portnet events for Finnish waters", async () => {
    const config = await tempConfig();
    const now = new Date("2026-08-13T12:00:00Z");
    const calls: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      calls.push(`${url.pathname}${url.search}`);
      if (url.pathname.endsWith("/locations")) return new Response(JSON.stringify({
        dataUpdatedTime: "2026-08-13T11:59:00Z",
        features: [{ mmsi: 230123456, geometry: { coordinates: [24.95, 60.17] }, properties: { mmsi: 230123456, sog: 0.1, cog: 360, navStat: 5, heading: 511, timestampExternal: Date.parse("2026-08-13T11:58:00Z") } }],
      }), { status: 200 });
      if (url.pathname.endsWith("/vessels/230123456")) return new Response(JSON.stringify({
        mmsi: 230123456, name: "FINNISH TEST", imo: 9876543, callSign: "OITest", destination: "FIHEL",
      }), { status: 200 });
      return new Response(JSON.stringify({
        dataUpdatedTime: "2026-08-13T11:50:00Z",
        portCalls: [{ mmsi: 230123456, vesselName: "FINNISH TEST", portToVisit: "FI HEL", prevPort: "FI TKU", portCallTimestamp: "2026-08-13T11:00:00Z", portAreaDetails: [{ portAreaName: "Helsinki", ata: "2026-08-12T06:00:00Z", atd: "2026-08-13T08:00:00Z" }] }],
      }), { status: 200 });
    }) as typeof fetch;
    const service = new VesselTrackingService({ ...config, vesselDataProvider: "digitraffic" }, fakeFetch, () => now);
    const result = await service.lookup("230123456");
    expect(result).toMatchObject({
      provider: "digitraffic",
      vessel: { name: "FINNISH TEST" },
      current: { navigationStatus: "靠泊", courseDegrees: null, headingDegrees: null, ageMinutes: 2 },
      latestArrival: { port: "Helsinki", locode: "FIHEL", source: "digitraffic_portcalls", inferred: false },
      latestDeparture: { port: "Helsinki", source: "digitraffic_portcalls", inferred: false },
    });
    expect(calls).toHaveLength(3);
    expect(result!.summaryZh).toContain("最近到港");
    const cached = await service.lookup("230123456");
    expect(cached.cacheHit).toBe(true);
    expect(calls).toHaveLength(3);
  });

  it("infers recent port arrival and departure from local AIS history and NGA WPI coordinates", async () => {
    const config = await tempConfig();
    const catalog = path.join(config.dataDir, "UpdatedPub150.csv");
    await writeFile(catalog, [
      "World Port Index Number,Main Port Name,Alternate Port Name,UN/LOCODE,Country Code,Latitude,Longitude",
      '50000,"HONG KONG, VICTORIA",,HKHKG,HK,22.3000,114.1700',
      "50000,SHENZHEN,,CNSZX,CN,22.5000,113.8500",
      "invalid,BROKEN PORT,,,,,",
    ].join("\n"));
    const imported = await importNgaWorldPortIndex(config, catalog);
    expect(imported).toMatchObject({ imported: 2, skipped: 1 });
    expect(portCatalogStatus(config)).toMatchObject({ source: "nga_wpi", ports: 2 });

    const store = new AisStreamStore(config);
    const position = (time: string, latitude: number, longitude: number, speed: number, navStatus: number) => store.ingest({
      MessageType: "PositionReport",
      Metadata: { MMSI: 477123456, ShipName: "FREE HISTORY SHIP", time_utc: time },
      Message: { PositionReport: { UserID: 477123456, Latitude: latitude, Longitude: longitude, Sog: speed, Cog: 90, TrueHeading: 90, NavigationalStatus: navStatus } },
    }, new Date(time));
    position("2026-08-10T00:00:00Z", 22.301, 114.171, 0, 5);
    position("2026-08-10T00:20:00Z", 22.302, 114.172, 0.2, 5);
    position("2026-08-10T02:00:00Z", 22.600, 114.600, 12, 0);

    const snapshot = store.lookup("477123456", new Date("2026-08-13T00:00:00Z"));
    expect(snapshot).toMatchObject({
      provider: "aisstream",
      latestArrival: { event: "arrival", port: "HONG KONG, VICTORIA", locode: "HKHKG", source: "ais_geofence_inference", inferred: true },
      latestDeparture: { event: "departure", port: "HONG KONG, VICTORIA", source: "ais_geofence_inference", inferred: true },
    });
    expect(snapshot!.summaryZh).toContain("推断最近到港");
    expect(snapshot!.warnings[0]).toContain("不是港口或船公司的官方 PortCalls");
  });

  it("exposes the read-only vertical-agent tools over MCP", async () => {
    const config = await tempConfig();
    const catalog = path.join(config.dataDir, "ports.csv");
    await writeFile(catalog, "World Port Index Number,Main Port Name,UN/LOCODE,Country Code,Latitude,Longitude\n1,HONG KONG,HKHKG,HK,22.3000,114.1700\n");
    await importNgaWorldPortIndex(config, catalog);
    const now = new Date();
    const store = new AisStreamStore(config);
    for (const [minutesAgo, latitude, longitude, speed, navStatus] of [
      [30, 22.301, 114.171, 0, 5],
      [10, 22.302, 114.172, 0.2, 5],
      [1, 22.600, 114.600, 12, 0],
    ] as Array<[number, number, number, number, number]>) {
      const timestamp = new Date(now.valueOf() - minutesAgo * 60_000).toISOString();
      store.ingest({
        MessageType: "PositionReport",
        Metadata: { MMSI: 477123456, ShipName: "MCP TEST SHIP", time_utc: timestamp },
        Message: { PositionReport: { UserID: 477123456, Latitude: latitude, Longitude: longitude, Sog: speed, NavigationalStatus: navStatus } },
      }, new Date(timestamp));
    }
    const server = buildSupplyChainMcpServer(new KnowledgeBase(config));
    const client = new Client({ name: "test-client", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(["kb_search", "kb_get", "kb_status", "system_troubleshoot", "vendor_support_search", "vessel_lookup"]));
    const status = await client.callTool({ name: "kb_status", arguments: {} });
    expect(status.isError).not.toBe(true);
    const vessel = await client.callTool({ name: "vessel_lookup", arguments: { mmsi: "477123456" } });
    expect(vessel.isError).not.toBe(true);
    expect(JSON.stringify(vessel)).toContain("ais_geofence_inference");
    await client.close();
    await server.close();
  });

  it("keeps SAP public vendor search separate and restricted to official production results", async () => {
    let requestedUrl = "";
    const fakeFetch = (async (input: string | URL | Request) => {
      requestedUrl = String(input);
      return new Response(JSON.stringify({
        status: "OK",
        data: { results: [
          { title: "<b>Posting Error</b>", url: "/docs/S4/topic.html", snippet: "Check <b>message</b> details.", product: "SAP S/4HANA", version: "2025", date: "2026-01-01", state: "PRODUCTION", documentType: "Topic" },
          { title: "Draft", url: "/docs/draft", snippet: "draft", state: "DRAFT" },
          { title: "Wrong domain", url: "https://example.com/fake", snippet: "fake", state: "PRODUCTION" },
        ] },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const result = await searchVendorSupport({ system: "SAP", query: "MIGO posting error", topK: 3 }, fakeFetch);
    expect(requestedUrl).toContain("help.sap.com/http.svc/elasticsearch");
    expect(requestedUrl).toContain("state=PRODUCTION");
    expect(result.conclusion).toBe("vendor_candidates_found");
    expect(result.evidence).toEqual([expect.objectContaining({ vendor: "sap", title: "Posting Error", officialDomain: "help.sap.com", product: "SAP S/4HANA" })]);
    expect(result.safetyNote).toContain("不是企业内部处理指令");
  });

  it("uses Microsoft Learn only for an explicitly identified Microsoft CRM", async () => {
    const fakeFetch = (async () => new Response(JSON.stringify({ results: [
      { title: "Dynamics troubleshooting", url: "https://learn.microsoft.com/en-us/troubleshoot/dynamics-365/test", description: "Official candidate", lastUpdatedDate: "2026-07-01", category: "Documentation" },
    ] }), { status: 200 })) as typeof fetch;
    const result = await searchVendorSupport({ system: "Microsoft Dynamics 365", query: "save error" }, fakeFetch);
    expect(result.searchedVendors).toEqual(["microsoft"]);
    expect(result.evidence[0]).toMatchObject({ vendor: "microsoft", officialDomain: "learn.microsoft.com" });
  });

  it("does not map a generic or private CRM to Microsoft", async () => {
    let called = false;
    const fakeFetch = (async () => { called = true; throw new Error("must not fetch"); }) as typeof fetch;
    const result = await searchVendorSupport({ system: "CRM+", query: "提交失败" }, fakeFetch);
    expect(called).toBe(false);
    expect(result.searchedVendors).toEqual([]);
    expect(result.conclusion).toBe("insufficient_vendor_evidence");
    expect(result.warnings[0]).toContain("无法从系统名称确认 CRM 厂商");
  });
});
