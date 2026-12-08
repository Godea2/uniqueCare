import { TRPCError } from "@trpc/server";
import { db } from "../db";
import type {
  Applications,
  CandidateOfferSends,
  Candidates,
  ComplianceDocuments,
  ComplianceRequirements,
  JobPostings,
  OfferDocumentRoles,
  OfferDocuments,
  OfferDocumentType,
} from "@db/schema";
import { documentDownloadUrl, readDocument, saveDocument } from "./cv-store";
import { emailCandidate, pushStage } from "./recruitment";
import { shouldRequestComplianceFromCandidate } from "./compliance-docs";
import { registerOutgoingDocument } from "./outgoing-docs";
import { audit, notifyRoles } from "../util";

export const OFFER_DOC_TYPES = ["offer_letter", "employment_contract"] as const;
export const MAX_OFFER_DOC_BYTES = 15 * 1024 * 1024;

export const OFFER_DOC_MIME: Record<string, string> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/msword": "doc",
};

export function sniffOfferUpload(bytes: Uint8Array, fileName: string): string | null {
  const lower = fileName.toLowerCase();
  const ascii = (from: number, to: number) => Buffer.from(bytes.slice(from, to)).toString("latin1");
  if (ascii(0, 5) === "%PDF-" && lower.endsWith(".pdf")) return "application/pdf";
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && lower.endsWith(".docx")) {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && lower.endsWith(".doc")) return "application/msword";
  return null;
}

export async function copyDocumentSnapshot(opts: {
  sourceKey: string;
  fileName: string;
  contentType: string;
  candidateId: number;
  applicationId: number;
}): Promise<{ key: string; fileName: string }> {
  const bytes = await readDocument(opts.sourceKey);
  if (!bytes) throw new TRPCError({ code: "NOT_FOUND", message: "The template file could not be read." });
  const { key } = await saveDocument(
    `candidate-${opts.candidateId}/offer-snapshots/${opts.applicationId}`,
    bytes,
    opts.fileName,
    opts.contentType,
  );
  return { key, fileName: opts.fileName };
}

async function documentRoleIds(documentId: number): Promise<number[]> {
  const rows = await db.from("offerDocumentRoles").eq("documentId", documentId).many<OfferDocumentRoles>();
  return rows.map((r) => Number(r.jobPostingId));
}

export async function listOfferDocuments(opts?: {
  docType?: OfferDocumentType;
  jobPostingId?: number;
  status?: string;
  q?: string;
  activeOnly?: boolean;
}) {
  let docs = await db.from("offerDocuments").order("id", "desc").many<OfferDocuments>();
  if (opts?.docType) docs = docs.filter((d) => d.docType === opts.docType);
  if (opts?.activeOnly) docs = docs.filter((d) => d.status === "active");
  else if (opts?.status) docs = docs.filter((d) => d.status === opts.status);
  else docs = docs.filter((d) => d.status !== "archived");
  if (opts?.q?.trim()) {
    const q = opts.q.trim().toLowerCase();
    docs = docs.filter((d) =>
      d.name.toLowerCase().includes(q)
      || (d.notes ?? "").toLowerCase().includes(q)
      || d.fileName.toLowerCase().includes(q));
  }
  const roles = await db.from("offerDocumentRoles").many<OfferDocumentRoles>();
  const jobs = await db.from("jobPostings").many<JobPostings>();
  let enriched = docs.map((d) => {
    const jobIds = roles.filter((r) => Number(r.documentId) === Number(d.id)).map((r) => Number(r.jobPostingId));
    return {
      ...d,
      jobPostingIds: jobIds,
      jobTitles: d.allRoles
        ? ["All roles"]
        : jobIds.map((id) => jobs.find((j) => Number(j.id) === id)?.title ?? `#${id}`),
    };
  });
  if (opts?.jobPostingId != null) {
    const jid = opts.jobPostingId;
    enriched = enriched.filter((d) => d.allRoles || d.jobPostingIds.includes(jid));
  }
  return enriched;
}

/** Active templates for a send dropdown — role matches first. */
export async function activeDocsForJob(docType: OfferDocumentType, jobPostingId: number) {
  const all = await listOfferDocuments({ docType, activeOnly: true });
  const matched = all.filter((d) => d.allRoles || d.jobPostingIds.includes(jobPostingId));
  const others = all.filter((d) => !matched.some((m) => Number(m.id) === Number(d.id)));
  return { matched, others, all };
}

export async function setDocumentRoles(documentId: number, jobPostingIds: number[], allRoles: boolean) {
  const existing = await db.from("offerDocumentRoles").eq("documentId", documentId).many<OfferDocumentRoles>();
  for (const row of existing) {
    await db.from("offerDocumentRoles").eq("id", row.id).delete();
  }
  if (allRoles) return;
  for (const jobPostingId of jobPostingIds) {
    await db.from("offerDocumentRoles").insert({ documentId, jobPostingId });
  }
}

export async function requiredComplianceVerified(app: Applications): Promise<boolean> {
  const cand = await db.from("candidates").eq("id", app.candidateId).first<Candidates>();
  const hasDrivingLicence = !!cand?.hasDrivingLicence;
  const reqs = (await db.from("complianceRequirements").eq("required", true).many<ComplianceRequirements>())
    .filter((r) => shouldRequestComplianceFromCandidate(r.key, { hasDrivingLicence }));
  if (hasDrivingLicence) {
    const driving = await db.from("complianceRequirements").eq("key", "driving_docs").first<ComplianceRequirements>();
    if (driving && !reqs.some((r) => r.key === "driving_docs")) reqs.push(driving);
  }
  const docs = await db.from("complianceDocuments")
    .eq("ownerType", "candidate").eq("ownerId", app.candidateId).many<ComplianceDocuments>();
  return reqs.length > 0 && reqs.every((r) =>
    docs.some((d) => d.requirementKey === r.key && d.status === "verified"));
}

const OFFER_SEND_STAGES = [
  "approved", "compliance_docs_requested", "compliance_docs_complete", "offer_sent",
] as const;

export function canSendOfferLetter(stage: string): boolean {
  return (OFFER_SEND_STAGES as readonly string[]).includes(stage)
    || ["offer_accepted", "training_booked", "online_training_in_progress", "dbs_verified", "training_complete"].includes(stage);
}

export async function contractReadiness(app: Applications): Promise<{
  ready: boolean;
  checks: { key: string; label: string; ok: boolean }[];
}> {
  const offerAccepted = ["offer_accepted", "training_booked", "online_training_in_progress", "dbs_verified", "training_complete", "hired"].includes(app.stage)
    || !!(await db.from("candidateOfferSends")
      .eq("applicationId", app.id).eq("docType", "offer_letter").eq("status", "accepted")
      .first<CandidateOfferSends>());
  const complianceVerified = await requiredComplianceVerified(app);
  const trainingOk = app.stage === "training_complete" || app.stage === "hired";
  const checks = [
    { key: "offer", label: "Offer letter accepted", ok: offerAccepted },
    { key: "compliance", label: "Compliance documents and referees verified", ok: complianceVerified },
    { key: "training", label: "Training completed", ok: trainingOk },
  ];
  return { ready: checks.every((c) => c.ok), checks };
}

export async function sendLibraryDocument(opts: {
  applicationId: number;
  documentId: number;
  message?: string | null;
  actor: string;
  baseUrl: string;
  forceResend?: boolean;
}): Promise<{ sendId: number }> {
  const app = await db.from("applications").eq("id", opts.applicationId).first<Applications>();
  if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "Application not found" });
  const doc = await db.from("offerDocuments").eq("id", opts.documentId).first<OfferDocuments>();
  if (!doc || doc.status !== "active") {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Choose an active document from the Offer Documents library." });
  }
  if (!doc.allRoles) {
    const roleIds = await documentRoleIds(Number(doc.id));
    if (roleIds.length && !roleIds.includes(Number(app.jobPostingId))) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "That document is not linked to this candidate's role." });
    }
  }

  if (doc.docType === "offer_letter") {
    if (!canSendOfferLetter(app.stage)) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Send an offer letter after the candidate has passed interview." });
    }
  } else {
    const ready = await contractReadiness(app);
    if (!ready.ready) {
      const missing = ready.checks.filter((c) => !c.ok).map((c) => c.label).join("; ");
      throw new TRPCError({ code: "BAD_REQUEST", message: `Employment contract is locked until: ${missing}` });
    }
  }

  const open = await db.from("candidateOfferSends")
    .eq("applicationId", app.id)
    .eq("docType", doc.docType)
    .many<CandidateOfferSends>();
  const blocking = open.find((s) => ["sent", "viewed", "accepted"].includes(s.status));
  if (blocking && !opts.forceResend) {
    if (blocking.status === "accepted") {
      throw new TRPCError({ code: "BAD_REQUEST", message: "This candidate has already accepted this document." });
    }
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "A document of this type is already outstanding. Withdraw it or use resend.",
    });
  }
  if (opts.forceResend) {
    for (const s of open.filter((x) => ["sent", "viewed"].includes(x.status))) {
      await db.from("candidateOfferSends").eq("id", s.id).update({
        status: "withdrawn", updatedAt: new Date(),
      });
    }
  }

  const snapshot = await copyDocumentSnapshot({
    sourceKey: doc.fileKey,
    fileName: doc.fileName,
    contentType: doc.contentType,
    candidateId: Number(app.candidateId),
    applicationId: Number(app.id),
  });

  const [send] = await db.from("candidateOfferSends").insert<CandidateOfferSends>({
    candidateId: app.candidateId,
    applicationId: app.id,
    documentId: doc.id,
    docType: doc.docType,
    documentName: doc.name,
    snapshotFileKey: snapshot.key,
    snapshotFileName: snapshot.fileName,
    snapshotContentType: doc.contentType,
    message: opts.message?.trim() || null,
    status: "sent",
    sentBy: opts.actor,
    sentAt: new Date(),
  });

  await registerOutgoingDocument({
    kind: doc.docType,
    title: `${doc.name} — application #${app.id}`,
    fileName: snapshot.fileName,
    fileKey: snapshot.key,
    contentType: doc.contentType,
    candidateId: Number(app.candidateId),
    applicationId: Number(app.id),
    relatedType: "candidate_offer_sends",
    relatedId: Number(send.id),
    issuedBy: opts.actor,
  }).catch(() => {});

  const bytes = await readDocument(snapshot.key);
  const attachment = bytes
    ? { filename: snapshot.fileName, content: bytes, contentType: doc.contentType }
    : undefined;

  if (doc.docType === "offer_letter") {
    if (!["offer_sent", "offer_accepted", "training_booked", "online_training_in_progress", "dbs_verified", "training_complete", "hired"].includes(app.stage)) {
      await pushStage(app.id, "offer_sent", opts.actor);
    }
    await emailCandidate(app.id, "offer_sent", opts.baseUrl, {
      note: opts.message?.trim() || undefined,
      attachment,
    });
  } else {
    await emailCandidate(app.id, "employment_contract_sent", opts.baseUrl, {
      note: opts.message?.trim() || undefined,
      attachment,
    });
  }

  await audit(opts.actor, `${doc.docType}_sent`, "candidate_offer_sends", send.id, {
    applicationId: app.id, documentId: doc.id, documentName: doc.name,
  });
  await notifyRoles(["admin", "super_admin"], {
    type: "hr",
    title: doc.docType === "offer_letter" ? "Offer letter sent" : "Employment contract sent",
    body: `${doc.name} emailed for application #${app.id}.`,
    link: `/recruitment/pipeline/${app.id}`,
  });

  return { sendId: Number(send.id) };
}

export async function withdrawLibrarySend(opts: {
  sendId: number;
  actor: string;
}): Promise<void> {
  const send = await db.from("candidateOfferSends").eq("id", opts.sendId).first<CandidateOfferSends>();
  if (!send) throw new TRPCError({ code: "NOT_FOUND" });
  if (!["sent", "viewed"].includes(send.status)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Only outstanding sends can be withdrawn." });
  }
  await db.from("candidateOfferSends").eq("id", send.id).update({
    status: "withdrawn", updatedAt: new Date(),
  });
  await audit(opts.actor, `${send.docType}_withdrawn`, "candidate_offer_sends", send.id, {
    applicationId: send.applicationId,
  });
}

export async function respondToLibrarySend(opts: {
  sendId: number;
  applicationId: number;
  accept: boolean;
  signedName?: string;
  declineReason?: string;
  ip?: string | null;
}): Promise<void> {
  const send = await db.from("candidateOfferSends").eq("id", opts.sendId).first<CandidateOfferSends>();
  if (!send || Number(send.applicationId) !== Number(opts.applicationId)) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Document not found." });
  }
  if (!["sent", "viewed"].includes(send.status)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "This document has already been responded to." });
  }
  if (opts.accept) {
    const name = opts.signedName?.trim();
    if (!name || name.length < 2) {
      throw new TRPCError({ code: "BAD_REQUEST", message: "Type your full name to accept." });
    }
    await db.from("candidateOfferSends").eq("id", send.id).update({
      status: "accepted",
      response: "accepted",
      signedName: name,
      signatureIp: opts.ip ?? null,
      respondedAt: new Date(),
      updatedAt: new Date(),
    });
    if (send.docType === "offer_letter") {
      const app = await db.from("applications").eq("id", send.applicationId).first<Applications>();
      if (app && app.stage === "offer_sent") {
        await pushStage(app.id, "offer_accepted", `Candidate (portal, signed as ${name})`);
      }
    }
    await notifyRoles(["admin", "super_admin"], {
      type: "hr",
      title: send.docType === "offer_letter" ? "Offer letter accepted" : "Employment contract signed",
      body: `${send.documentName} accepted for application #${send.applicationId}.`,
      link: `/recruitment/pipeline/${send.applicationId}`,
    });
    await audit("Candidate (portal)", `${send.docType}_accepted`, "candidate_offer_sends", send.id);
  } else {
    await db.from("candidateOfferSends").eq("id", send.id).update({
      status: "declined",
      response: "declined",
      declineReason: opts.declineReason?.trim() || null,
      respondedAt: new Date(),
      updatedAt: new Date(),
    });
    await notifyRoles(["admin", "super_admin"], {
      type: "hr",
      title: send.docType === "offer_letter" ? "Offer letter declined" : "Employment contract declined",
      body: `${send.documentName} declined for application #${send.applicationId}.${opts.declineReason ? ` Reason: ${opts.declineReason}` : ""}`,
      link: `/recruitment/pipeline/${send.applicationId}`,
    });
    await audit("Candidate (portal)", `${send.docType}_declined`, "candidate_offer_sends", send.id);
  }
}

export async function markSendViewed(sendId: number, applicationId: number) {
  const send = await db.from("candidateOfferSends").eq("id", sendId).first<CandidateOfferSends>();
  if (!send || Number(send.applicationId) !== Number(applicationId)) return;
  if (send.status !== "sent") return;
  await db.from("candidateOfferSends").eq("id", send.id).update({
    status: "viewed", viewedAt: new Date(), updatedAt: new Date(),
  });
}

export async function librarySendDownloadUrl(send: CandidateOfferSends) {
  return documentDownloadUrl(send.snapshotFileKey);
}
