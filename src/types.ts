export const DOCUMENT_TYPES = [
  "company_policy",
  "framework_agreement",
  "sop",
  "flow_diagram",
  "handwritten_sop",
  "notes",
  "other",
] as const;

export type DocumentType = (typeof DOCUMENT_TYPES)[number];
export type ReviewStatus = "draft" | "approved" | "rejected";
export type ProcessingStatus = "inventoried" | "processing" | "needs_llm" | "ready" | "failed";
export type RiskLevel = "high" | "medium" | "low";
export type SourceKind = "pdf" | "docx" | "pptx" | "xlsx" | "image" | "text";

export interface SourceLocator {
  kind: SourceKind;
  page?: number;
  slide?: number;
  hidden?: boolean;
  sheet?: string;
  range?: string;
  label: string;
}

export interface AppConfig {
  dataDir: string;
  dbPath: string;
  obsidianVaultPath: string;
  llmBaseUrl?: string;
  llmApiKey?: string;
  textModel?: string;
  visionModel?: string;
  embeddingModel?: string;
  lowTextThreshold: number;
  chunkSize: number;
  chunkOverlap: number;
  topK: number;
  vesselDataProvider: "hybrid" | "vesselfinder" | "aisstream" | "digitraffic";
  vesselFinderApiKey?: string;
  vesselFinderBaseUrl: string;
  vesselCacheTtlMinutes: number;
  vesselPortCallIntervalMinutes: number;
  vesselIncludeSatellite: boolean;
  aisStreamApiKey?: string;
  aisStreamUrl: string;
  aisStreamMaxAgeMinutes: number;
  aisHistoryDays: number;
  aisPortRadiusNauticalMiles: number;
  aisPortMinDwellMinutes: number;
  digitrafficBaseUrl: string;
  digitrafficUser: string;
}

export interface VesselPortEvent {
  event: "arrival" | "departure";
  timestamp: string;
  port: string | null;
  country: string | null;
  locode: string | null;
  ageHours: number;
  relativeTimeZh: string;
  source: "vesselfinder_portcalls" | "digitraffic_portcalls" | "ais_geofence_inference";
  inferred: boolean;
}

export interface VesselMovementSnapshot {
  provider: "vesselfinder" | "aisstream" | "digitraffic";
  mmsi: string;
  fetchedAt: string;
  cacheHit: boolean;
  vessel: {
    name: string | null;
    imo: number | null;
    callsign: string | null;
  };
  current: {
    timestamp: string | null;
    ageMinutes: number | null;
    latitude: number | null;
    longitude: number | null;
    speedKnots: number | null;
    courseDegrees: number | null;
    headingDegrees: number | null;
    navigationStatusCode: number | null;
    navigationStatus: string;
    destination: string | null;
    destinationLocode: string | null;
    eta: string | null;
    source: "terrestrial" | "satellite" | "unknown";
    zone: string | null;
  };
  recentEvents: VesselPortEvent[];
  latestArrival: VesselPortEvent | null;
  latestDeparture: VesselPortEvent | null;
  lastVoyage: {
    departureAt: string | null;
    lastPort: string | null;
    lastCountry: string | null;
    locode: string | null;
  } | null;
  summaryZh: string;
  warnings: string[];
}

export interface SystemIssueDiagnosis {
  system: string;
  module: string | null;
  transactionOrPage: string | null;
  errorCode: string | null;
  symptom: string;
  processStage: string | null;
  searchedQueries: string[];
  evidence: SearchResult[];
  missingInformation: string[];
  conclusion: "evidence_found" | "insufficient_evidence";
  safetyNote: string;
}

export type VendorSupportProvider = "sap" | "microsoft";

export interface VendorSupportEvidence {
  vendor: VendorSupportProvider;
  title: string;
  url: string;
  snippet: string;
  product: string | null;
  version: string | null;
  publishedOrUpdatedAt: string | null;
  sourceType: string | null;
  officialDomain: "help.sap.com" | "learn.microsoft.com";
}

export interface VendorSupportSearchResult {
  system: string;
  query: string;
  requestedVendor: "auto" | VendorSupportProvider;
  searchedVendors: VendorSupportProvider[];
  fetchedAt: string;
  evidence: VendorSupportEvidence[];
  warnings: string[];
  conclusion: "vendor_candidates_found" | "insufficient_vendor_evidence";
  safetyNote: string;
}

export interface FileInventoryItem {
  absolutePath: string;
  relativePath: string;
  filename: string;
  extension: string;
  sizeBytes: number;
  mtimeMs: number;
  sha256: string;
  pageCount: number | null;
  duplicateOf?: string;
}

export interface ExtractedPage {
  pageNumber: number;
  text: string;
  visualText?: string;
  imagePath?: string;
  extractionMethod: "text" | "vision" | "text+vision";
  confidence: number;
  locator?: SourceLocator;
}

export interface ExtractedDocument {
  pageCount: number;
  pages: ExtractedPage[];
}

export interface CitationAnchor {
  page: number;
  quote: string;
  locator?: SourceLocator;
}

export interface ProcessStep {
  stepNumber: number;
  title: string;
  role: string | null;
  preconditions: string[];
  inputs: string[];
  actions: string[];
  decisions: string[];
  outputs: string[];
  exceptions: string[];
  citations: CitationAnchor[];
}

export interface FlowNode {
  id: string;
  label: string;
  role: string | null;
  kind: "start" | "action" | "decision" | "end" | "unknown";
  page: number;
}

export interface FlowEdge {
  from: string;
  to: string;
  condition: string | null;
}

export interface AgreementClause {
  category: "term" | "scope" | "fees" | "liability" | "termination" | "dispute" | "other";
  summary: string;
  citations: CitationAnchor[];
}

export interface StructuredDocument {
  title: string;
  documentType: DocumentType;
  summary: string;
  topics: string[];
  region: string | null;
  transportMode: string | null;
  ownerDepartment: string | null;
  versionLabel: string | null;
  effectiveDate: string | null;
  riskLevel: RiskLevel;
  processSteps: ProcessStep[];
  flowNodes: FlowNode[];
  flowEdges: FlowEdge[];
  agreementClauses: AgreementClause[];
  candidateContacts: Array<{ name: string; role: string | null; page: number; quote: string }>;
  missingFields: string[];
  warnings: string[];
}

export interface SearchFilters {
  documentType?: DocumentType;
  region?: string;
  transportMode?: string;
  reviewStatus?: ReviewStatus;
  currentOnly?: boolean;
}

export interface SearchResult {
  chunkId: string;
  documentId: string;
  filename: string;
  title: string;
  documentType: DocumentType;
  riskLevel: RiskLevel;
  reviewStatus: ReviewStatus;
  pageFrom: number;
  pageTo: number;
  content: string;
  quote: string;
  sourceLocator?: SourceLocator;
  score: number;
}

export interface OfflinePageUpdate {
  pageNumber: number;
  visualText?: string;
  confidence?: number;
  locator?: SourceLocator;
}

export interface OfflineStructurePackage {
  documentId: string;
  processor: "codex_bootstrap";
  processedAt: string;
  sourceSha256: string;
  batch?: { index: number; total: number; pageFrom: number; pageTo: number };
  batches?: Array<{ index: number; total: number; pageFrom: number; pageTo: number }>;
  errors?: Array<{ pageNumber: number; stage: "visual_ocr" | "structure"; message: string }>;
  pageUpdates: OfflinePageUpdate[];
  structured: StructuredDocument;
}

export interface KnowledgeStatus {
  documents: number;
  currentDocuments: number;
  draftDocuments: number;
  approvedDocuments: number;
  rejectedDocuments: number;
  readyDocuments: number;
  failedDocuments: number;
  chunks: number;
  indexedChunks: number;
  obsidianIndexActive: boolean;
  obsidianIndexedChunks: number;
  pendingObsidianReviews: number;
  pendingReviews: number;
  errors: number;
  lastIndexedAt: string | null;
}

export interface HandoffWorkItem {
  text: string;
  owner: string | null;
  dueDate: string | null;
  nextAction: string | null;
  sourceChunkIds: string[];
}

export interface HandoffRisk {
  description: string;
  severity: "high" | "medium" | "low";
  mitigation: string | null;
  owner: string | null;
  sourceChunkIds: string[];
}

export interface HandoffDecision {
  decision: string;
  reason: string | null;
  sourceChunkIds: string[];
}

export interface HandoffContact {
  name: string;
  role: string | null;
  confirmed: boolean;
  notes: string | null;
}

export interface HandoffDraftInput {
  title: string;
  objective: string | null;
  currentStatus: string;
  completed: HandoffWorkItem[];
  pending: HandoffWorkItem[];
  risks: HandoffRisk[];
  decisions: HandoffDecision[];
  contacts: HandoffContact[];
  sourceChunkIds: string[];
}

export interface HandoffSource {
  chunkId: string;
  documentId: string;
  filename: string;
  location: string;
  quote: string;
  reviewStatus: ReviewStatus;
  riskLevel: RiskLevel;
}

export interface HandoffRecord {
  id: string;
  status: "draft" | "approved";
  createdAt: string;
  updatedAt: string;
  approvedAt: string | null;
  reviewerNote: string | null;
  input: HandoffDraftInput;
  sources: HandoffSource[];
  warnings: string[];
}
