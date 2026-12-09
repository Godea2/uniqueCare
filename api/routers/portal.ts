import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createRouter, publicQuery } from "../middleware";
import { db } from "../db";
import type {
  Applications, Candidates, JobPostings, PreInterviewForms, InterviewSlots,
  InterviewBookings, ComplianceDocuments, ComplianceRequirements, OfferLetters,
  CandidateOfferSends,
  TrainingCourses, TrainingSessions, TrainingEnrolments,
} from "@db/schema";
import { waitUntil } from "@vercel/functions";
import { audit, notifyRoles } from "../util";
import { documentUploadTarget, inspectDocument, removeDocument, saveDocument, sniffDocument } from "../lib/cv-store";
import { appUrl } from "../lib/app-url";
import { complianceApplication, emailCandidate, emailSlotsOpenIfAny, slotOpenForJob as slotOpen, slotStartsInFuture } from "../lib/recruitment";
import { sessionWhen, sessionWhere } from "../lib/training";
import { slotCapacity, slotUiState, SLOT_STATE_LABEL } from "../lib/interview-slots";
import {
  isHrOnlyComplianceKey,
  isRemovedComplianceKey,
  resolveComplianceRequirement,
} from "../lib/compliance-docs";
import {
  isProofOfAddressKey,
  isProofOfAddressType,
  validateFormReferees,
} from "@contracts/compliance";
import { recordTrainingOutcome } from "../lib/training-outcome";
import { librarySendDownloadUrl, markSendViewed, respondToLibrarySend } from "../lib/offer-documents";
import { DbError } from "../db";

async function appByToken(portalToken: string) {
  const app = await db.from("applications").eq("portalToken", portalToken).first<Applications>();
  if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "Portal link not valid. Please use the link from your email." });
  const candidate = await db.from("candidates").eq("id", app.candidateId).first<Candidates>();
  const job = await db.from("jobPostings").eq("id", app.jobPostingId).first<JobPostings>();
  return { app, candidate: candidate!, job: job! };
}

async function enrolMandatoryOnline(candidateId: number) {
  const courses = await db.from("trainingCourses").eq("mandatory", true).many<TrainingCourses>();
  for (const c of courses.filter((c) => c.type === "online")) {
    const has = await db.from("trainingEnrolments")
      .eq("courseId", c.id).eq("personType", "candidate")
      .eq("personId", candidateId).first<TrainingEnrolments>();
    if (!has) {
      await db.from("trainingEnrolments").insert({
        courseId: c.id, personType: "candidate", personId: candidateId, status: "invited",
      });
    }
  }
  return courses;
}

async function notifyOfferAccepted(app: Applications, candidate: Candidates, baseUrl: string) {
  const courses = await db.from("trainingCourses").eq("mandatory", true).many<TrainingCourses>();
  const upcoming = (await db.from("trainingSessions").gt("startsAt", new Date()).many<TrainingSessions>())
    .filter((s) => courses.some((c) => c.id === s.courseId));
  await notifyRoles(["admin", "super_admin"], {
    type: "hr", title: `Offer accepted — ${candidate.firstName} ${candidate.lastName}`,
    body: upcoming.length
      ? "Online training has been assigned. They have been asked to book a classroom induction."
      : "Online training has been assigned. There are no induction dates yet. Add one in Training so they can book.",
    link: upcoming.length ? `/recruitment/pipeline/${app.id}` : "/recruitment/training",
  });
  const online = courses.filter((c) => c.type === "online").length;
  waitUntil(emailCandidate(Number(app.id), "training_invite", baseUrl, {
    note: [
      online ? `You have ${online} online course${online === 1 ? "" : "s"} to complete.` : "",
      upcoming.length ? "Induction dates are open now." : "We will email you as soon as an induction date is available.",
    ].filter(Boolean).join(" "),
  }).catch(() => {}));
}

/** Upcoming sessions as a candidate sees them; the joining link only once they have a place. */
async function portalSessions(sessions: TrainingSessions[], courses: TrainingCourses[], mine: TrainingEnrolments[]) {
  const ids = sessions.map((s) => s.id);
  const booked = ids.length ? await db.from("trainingEnrolments").in("sessionId", ids).many<TrainingEnrolments>() : [];
  return sessions
    .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime())
    .map((s) => {
      const hasPlace = mine.some((e) => Number(e.sessionId) === Number(s.id));
      return {
        id: s.id, courseId: s.courseId, startsAt: s.startsAt, endsAt: s.endsAt, location: s.location,
        capacity: s.capacity, courseTitle: courses.find((c) => c.id === s.courseId)?.title ?? "Induction",
        delivery: s.delivery ?? "in_person", trainerName: s.trainerName, notes: s.notes ?? null,
        meetingUrl: hasPlace ? s.meetingUrl ?? null : null,
        placesLeft: Math.max(0, (s.capacity ?? 12) - booked.filter((e) => e.sessionId === s.id).length),
      };
    });
}

const MAX_DOC_BYTES = 10 * 1024 * 1024;
const TOO_LARGE = "Files must be 10 MB or smaller.";
const WRONG_TYPE = "Upload a PDF, photo (JPG, PNG, HEIC) or Word document.";

/** The requested document a portal upload is for, if the application can still take uploads. */
async function docForUpload(token: string, requirementKey: string) {
  const { app, candidate } = await appByToken(token);
  if (["rejected", "withdrawn", "screened_out"].includes(app.stage)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "This application is closed." });
  }
  const doc = await db.from("complianceDocuments")
    .eq("ownerType", "candidate")
    .eq("ownerId", candidate.id)
    .eq("requirementKey", requirementKey)
    .first<ComplianceDocuments>();
  if (!doc) throw new TRPCError({ code: "NOT_FOUND", message: "We have not asked for this document." });
  if (doc.status === "verified") throw new TRPCError({ code: "BAD_REQUEST", message: "This document is already verified." });
  return { app, candidate, doc };
}

function activeDocs(docs: ComplianceDocuments[]) {
  return docs.filter((d) =>
    d.status !== "cancelled"
    && !isRemovedComplianceKey(d.requirementKey)
    && !isHrOnlyComplianceKey(d.requirementKey));
}

async function afterDocSubmitted({ app, candidate, doc, baseUrl }: {
  app: Applications; candidate: Candidates; doc: ComplianceDocuments; baseUrl: string;
}) {
  await audit("Candidate (portal)", "document_uploaded", "applications", app.id, { requirement: doc.requirementKey });
  const docs = activeDocs(
    await db.from("complianceDocuments").eq("ownerType", "candidate").eq("ownerId", candidate.id).many<ComplianceDocuments>(),
  );
  const outstanding = docs.filter((d) => d.status === "requested" || d.status === "rejected").length;
  const toCheck = docs.filter((d) => d.status === "uploaded").length;
  const name = `${candidate.firstName} ${candidate.lastName}`;
  const firstSubmit = doc.status === "requested" || doc.status === "rejected";
  if (firstSubmit && outstanding === 0) {
    const forApp = (await complianceApplication(Number(candidate.id))) ?? app;
    await notifyRoles(["admin", "super_admin"], {
      type: "hr", title: `Documents ready to check — ${name}`,
      body: `${name} has sent every document. ${toCheck} ${toCheck === 1 ? "is" : "are"} waiting for you to check.`,
      link: "/recruitment/compliance",
    });
    waitUntil(emailCandidate(Number(forApp.id), "documents_received", baseUrl).catch(() => {}));
  } else if (doc.status === "rejected") {
    const req = await db.from("complianceRequirements").eq("key", doc.requirementKey).first<ComplianceRequirements>();
    const resolved = req ? resolveComplianceRequirement(req) : null;
    await notifyRoles(["admin", "super_admin"], {
      type: "hr", title: `Replacement document to check — ${name}`,
      body: `${resolved?.label ?? doc.requirementKey.replace(/_/g, " ")} was sent again after it was rejected.`,
      link: "/recruitment/compliance",
    });
  }
  return { ok: true, outstanding, allSent: outstanding === 0 };
}

async function recordUpload({ app, candidate, doc, fileName, key, baseUrl, textValue }: {
  app: Applications; candidate: Candidates; doc: ComplianceDocuments; fileName: string; key: string; baseUrl: string;
  textValue?: string | null;
}) {
  const patch: Record<string, unknown> = {
    status: "uploaded", fileName, fileKey: key, rejectionReason: null,
  };
  if (textValue !== undefined) patch.textValue = textValue;
  await db.from("complianceDocuments").eq("id", doc.id).update(patch);
  return afterDocSubmitted({ app, candidate, doc, baseUrl });
}

export const portalRouter = createRouter({
  get: publicQuery
    .input(z.object({ token: z.string() }))
    .query(async ({ input }) => {
      const { app, candidate, job } = await appByToken(input.token);
      const form = await db.from("preInterviewForms").eq("applicationId", app.id).first<PreInterviewForms>() ?? null;
      const booking = await db.from("interviewBookings")
        .eq("applicationId", app.id).eq("status", "booked").first<InterviewBookings>() ?? null;
      const slot = booking ? await db.from("interviewSlots").eq("id", booking.slotId).first<InterviewSlots>() : null;
      const formsComplete = ["pre_interview_forms_complete", "interview_booked", "interviewed", "approved", "compliance_docs_requested", "compliance_docs_complete", "offer_sent", "offer_accepted", "training_booked", "online_training_in_progress", "dbs_verified", "training_complete", "hired"].includes(app.stage);
      const canSeeProposed = formsComplete || app.stage === "pre_interview_forms_sent" || app.stage === "shortlisted";
      const slotBookings = await db.from("interviewBookings").eq("status", "booked").many<InterviewBookings>();
      const myBookedSlotId = booking ? Number(booking.slotId) : null;
      const allSlots = (formsComplete || canSeeProposed)
        ? await db.from("interviewSlots").order("startsAt", "asc").many<InterviewSlots>()
        : [];
      // Shared job pool only — private proposed times are returned separately.
      // Past and full slots are never returned to candidates.
      const openSlots = formsComplete ? allSlots.filter((s) => {
        if (!(s.applicationId == null || s.applicationId === undefined)) return false;
        if (!slotOpen(s, Number(job.id))) return false;
        if (!slotStartsInFuture(s.startsAt)) return false;
        const bookedCount = slotBookings.filter((b) => Number(b.slotId) === Number(s.id)).length;
        if (bookedCount >= slotCapacity(s) && Number(s.id) !== myBookedSlotId) return false;
        return true;
      }) : [];
      const proposedRaw = allSlots.filter((s) =>
        Number(s.applicationId) === Number(app.id) && slotStartsInFuture(s.startsAt));
      const appBookings = await db.from("interviewBookings").eq("applicationId", app.id).many<InterviewBookings>();
      const docs = await db.from("complianceDocuments")
        .eq("ownerType", "candidate").eq("ownerId", candidate.id).many<ComplianceDocuments>();
      const reqs = await db.from("complianceRequirements").many<ComplianceRequirements>();
      const offer = await db.from("offerLetters").eq("applicationId", app.id).order("id", "desc").first<OfferLetters>() ?? null;
      const enrolments = await db.from("trainingEnrolments")
        .eq("personType", "candidate").eq("personId", candidate.id).many<TrainingEnrolments>();
      const courses = await db.from("trainingCourses").many<TrainingCourses>();
      const sessions = await db.from("trainingSessions").gt("startsAt", new Date()).many<TrainingSessions>();
      const complianceDone = ["compliance_docs_complete", "offer_sent", "offer_accepted", "training_booked", "online_training_in_progress", "dbs_verified", "training_complete", "hired"].includes(app.stage);
      const offerAccepted = ["offer_accepted", "training_booked", "online_training_in_progress", "dbs_verified", "training_complete", "hired"].includes(app.stage);
      return {
        application: app, candidate, job, form, booking, slot,
        availableSlots: openSlots.map((s) => {
          const bookedCount = slotBookings.filter((b) => Number(b.slotId) === Number(s.id)).length;
          const capacity = slotCapacity(s);
          const state = slotUiState({
            slotId: Number(s.id), capacity, bookedCount, myBookedSlotId,
          });
          return {
            ...s,
            bookedCount,
            capacity,
            state,
            stateLabel: SLOT_STATE_LABEL[state],
          };
        }),
        proposedSlots: proposedRaw.map((s) => ({
          ...s,
          booking: appBookings.find((b) => Number(b.slotId) === Number(s.id) && b.status === "booked") ?? null,
        })),
        docs: activeDocs(docs)
          .map((d) => {
            const raw = reqs.find((r) => r.key === d.requirementKey);
            const requirement = raw
              ? resolveComplianceRequirement(raw)
              : resolveComplianceRequirement({ key: d.requirementKey, label: d.requirementKey.replace(/_/g, " ") });
            return { ...d, requirement };
          }),
        // Only expose issued offers to the candidate (drafts stay internal until sent).
        offer: offer?.sentAt ? offer : null, complianceDone, offerAccepted,
        librarySends: (await db.from("candidateOfferSends").eq("applicationId", app.id).order("id", "desc").many<CandidateOfferSends>())
          .filter((s) => s.status !== "withdrawn"),
        enrolments: enrolments.map((e) => ({ ...e, course: courses.find((c) => c.id === e.courseId) })),
        sessions: offerAccepted ? await portalSessions(sessions, courses, enrolments) : [],
        stageIndex: APPLICATION_STAGE_ORDER.indexOf(app.stage),
      };
    }),

  saveForm: publicQuery
    .input(z.object({
      token: z.string(),
      data: z.record(z.string(), z.unknown()),
      submit: z.boolean().default(false),
    }))
    .mutation(async ({ input, ctx }) => {
      const { app } = await appByToken(input.token);
      if (!["pre_interview_forms_sent", "shortlisted"].includes(app.stage))
        throw new TRPCError({ code: "BAD_REQUEST", message: "The form is not open for this application." });
      if (input.submit) {
        const path = typeof input.data.refereePath === "string" ? input.data.refereePath : undefined;
        const refErr = validateFormReferees(path, input.data.referees);
        if (refErr) throw new TRPCError({ code: "BAD_REQUEST", message: refErr });
        for (const key of ["fullAddress", "employmentHistory"] as const) {
          if (!String(input.data[key] ?? "").trim()) {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Please complete all required form fields." });
          }
        }
        if (input.data.healthDeclaration !== true || input.data.dbsConsent !== true || input.data.fitnessDeclaration !== true) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Please confirm all declarations before submitting." });
        }
      }
      const existing = await db.from("preInterviewForms").eq("applicationId", app.id).first<PreInterviewForms>();
      const merged = { ...((existing?.data as object) ?? {}), ...input.data };
      if (existing) {
        await db.from("preInterviewForms").eq("id", existing.id).update({
          data: merged as never, submittedAt: input.submit ? new Date() : null,
        });
      } else {
        await db.from("preInterviewForms").insert({
          applicationId: app.id, data: merged as never, submittedAt: input.submit ? new Date() : null,
        });
      }
      if (input.submit && app.stage === "pre_interview_forms_sent") {
        const history = [...((app.stageHistory as never[]) ?? []), {
          from: "pre_interview_forms_sent", to: "pre_interview_forms_complete",
          actor: "Candidate (portal)", at: new Date().toISOString(),
        }];
        await db.from("applications").eq("id", app.id).update({ stage: "pre_interview_forms_complete", stageHistory: history as never });
        await audit("Candidate (portal)", "pre_interview_form_submitted", "applications", app.id);
        await notifyRoles(["admin", "super_admin"], {
          type: "hr", title: "Pre-interview form completed",
          body: `Application #${app.id} can now book an interview. Make sure there are open interview slots.`,
          link: `/recruitment/pipeline/${app.id}`,
        });
        // Await so the slots email is queued before the serverless response ends.
        await emailSlotsOpenIfAny({ ...app, stage: "pre_interview_forms_complete" }, appUrl(ctx.req)).catch(() => {});
      }
      return { ok: true };
    }),

  bookSlot: publicQuery
    .input(z.object({ token: z.string(), slotId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const { app, candidate, job } = await appByToken(input.token);
      if (!["pre_interview_forms_complete", "interview_booked"].includes(app.stage))
        throw new TRPCError({ code: "BAD_REQUEST", message: "Interview booking unlocks once your pre-interview form is complete." });
      const slot = await db.from("interviewSlots").eq("id", input.slotId).first<InterviewSlots>();
      if (!slot) throw new TRPCError({ code: "NOT_FOUND", message: "This slot is no longer available." });
      if (slot.applicationId != null && Number(slot.applicationId) !== Number(app.id)) {
        throw new TRPCError({ code: "FORBIDDEN", message: "This interview time was offered to a different candidate." });
      }
      // Private proposed slots skip the shared job-pool open check
      if (slot.applicationId == null && !slotOpen(slot, Number(job.id))) {
        throw new TRPCError({ code: "NOT_FOUND", message: "This interview time is no longer available. Please refresh and pick another." });
      }
      if (!slotStartsInFuture(slot.startsAt)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This interview time has already passed. Please refresh and pick another." });
      }
      const capacity = slotCapacity(slot);
      const current = await db.from("interviewBookings").eq("applicationId", app.id).eq("status", "booked").first<InterviewBookings>();
      if (current && Number(current.slotId) === Number(slot.id)) {
        return { ok: true, teamsMeetingUrl: slot.teamsMeetingUrl };
      }
      const booked = await db.from("interviewBookings").eq("slotId", slot.id).eq("status", "booked").count();
      if (booked >= capacity) {
        throw new TRPCError({ code: "CONFLICT", message: "This slot is now full — please pick another." });
      }
      // Release any previous booking (reschedule) before claiming the new seat.
      await db.from("interviewBookings").eq("applicationId", app.id).eq("status", "booked").update({ status: "cancelled" });
      let createdId: number | null = null;
      try {
        const [row] = await db.from("interviewBookings").insert<InterviewBookings>({
          slotId: slot.id, applicationId: app.id, status: "booked",
        });
        createdId = Number(row.id);
      } catch (err) {
        if (err instanceof DbError && /duplicate|unique/i.test(err.message)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "You already have an interview booked. Refresh the page and try again if you need to change it.",
          });
        }
        throw err;
      }
      // Race-safe capacity check: if we overshot, roll our booking back.
      const after = await db.from("interviewBookings").eq("slotId", slot.id).eq("status", "booked").count();
      if (after > capacity && createdId != null) {
        await db.from("interviewBookings").eq("id", createdId).update({ status: "cancelled" });
        throw new TRPCError({ code: "CONFLICT", message: "This slot is now full — please pick another." });
      }
      if (app.stage === "pre_interview_forms_complete") {
        const history = [...((app.stageHistory as never[]) ?? []), {
          from: app.stage, to: "interview_booked", actor: "Candidate (portal)", at: new Date().toISOString(),
        }];
        await db.from("applications").eq("id", app.id).update({ stage: "interview_booked", stageHistory: history as never });
      }
      await audit("Candidate (portal)", "interview_booked", "applications", app.id, { slotId: slot.id, email: candidate.email });
      const when = new Date(slot.startsAt).toLocaleString("en-GB", {
        timeZone: "Europe/London", weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
      });
      const interviewLink = slot.teamsMeetingUrl?.trim() || null;
      let confirmationEmailSkipped = false;
      if (!interviewLink) {
        // Do not invent a link or send a confirmation with a blank placeholder.
        confirmationEmailSkipped = true;
        await notifyRoles(["admin", "super_admin"], {
          type: "hr",
          title: `Interview booked — missing meeting link`,
          body: `${candidate.firstName} ${candidate.lastName} booked ${when} for ${job.title}, but this slot has no interview link so the confirmation email was not sent. Add a meeting link on the slot / re-offer times.`,
          link: `/recruitment/pipeline/${app.id}`,
        });
      } else {
        await emailCandidate(Number(app.id), "interview_booked", appUrl(ctx.req), {
          when,
          where: slot.locationText ?? "Video interview",
          interviewLink,
        });
        await notifyRoles(["admin", "super_admin"], {
          type: "hr", title: `Interview booked — ${candidate.firstName} ${candidate.lastName}`,
          body: `${job.title}, ${when}.`, link: `/recruitment/pipeline/${app.id}`,
        });
      }
      return {
        ok: true as const,
        teamsMeetingUrl: interviewLink,
        confirmationEmailSkipped,
      };
    }),

  /** Step 1 of an upload: a one-time storage link the browser sends the file to directly. */
  docUploadUrl: publicQuery
    .input(z.object({
      token: z.string(), requirementKey: z.string().min(1).max(60),
      fileName: z.string().min(1).max(255), size: z.number().int().positive(),
    }))
    .mutation(async ({ input }) => {
      if (isRemovedComplianceKey(input.requirementKey) || isHrOnlyComplianceKey(input.requirementKey)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This document is not collected from candidates." });
      }
      const { candidate } = await docForUpload(input.token, input.requirementKey);
      const req = await db.from("complianceRequirements").eq("key", input.requirementKey).first<ComplianceRequirements>();
      const resolved = req
        ? resolveComplianceRequirement(req)
        : resolveComplianceRequirement({ key: input.requirementKey, label: input.requirementKey });
      if (resolved.inputKind === "text") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This item needs text details, not a file upload." });
      }
      if (input.size > MAX_DOC_BYTES) throw new TRPCError({ code: "BAD_REQUEST", message: TOO_LARGE });
      try {
        return await documentUploadTarget(`candidate-${candidate.id}`, input.fileName);
      } catch (err) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err instanceof Error ? err.message : "Upload failed." });
      }
    }),

  /** Step 2: check what arrived in storage and record it against the requirement. */
  confirmDoc: publicQuery
    .input(z.object({
      token: z.string(), requirementKey: z.string().min(1).max(60),
      fileName: z.string().min(1).max(255), key: z.string().min(1).max(400),
      /** PoA subtype, or "Full Driver's Licence" confirmation for driving_docs. */
      documentType: z.string().trim().min(1).max(80).optional(),
      confirmFullLicence: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const { app, candidate, doc } = await docForUpload(input.token, input.requirementKey);
      if (!input.key.startsWith(`candidate-${candidate.id}/`) || input.key.includes("..")) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "That upload does not belong to this application." });
      }
      let textValue: string | null | undefined;
      if (isProofOfAddressKey(input.requirementKey)) {
        if (!input.documentType || !isProofOfAddressType(input.documentType)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Please select the proof of address type (Utility Bill, Bank Statement, HMRC Reference Document, or Full Driver's License).",
          });
        }
        textValue = input.documentType;
      }
      if (input.requirementKey === "driving_docs") {
        if (input.confirmFullLicence !== true) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Please confirm this is a Full driver's licence. Provisional licences are not accepted.",
          });
        }
        textValue = "Full Driver's Licence";
      }
      const stored = await inspectDocument(input.key);
      if (!stored) throw new TRPCError({ code: "BAD_REQUEST", message: "Your file did not reach us. Please try again." });
      if (stored.size > MAX_DOC_BYTES) {
        await removeDocument(input.key);
        throw new TRPCError({ code: "BAD_REQUEST", message: TOO_LARGE });
      }
      if (!sniffDocument(stored.head, input.fileName)) {
        await removeDocument(input.key);
        throw new TRPCError({ code: "BAD_REQUEST", message: WRONG_TYPE });
      }
      return recordUpload({
        app, candidate, doc, fileName: input.fileName, key: input.key,
        baseUrl: appUrl(ctx.req), textValue,
      });
    }),

  /** Text-field requirements (share code, bank details, references). */
  submitDocText: publicQuery
    .input(z.object({
      token: z.string(),
      requirementKey: z.string().min(1).max(60),
      text: z.string().trim().min(1).max(4000),
    }))
    .mutation(async ({ input, ctx }) => {
      const { app, candidate, doc } = await docForUpload(input.token, input.requirementKey);
      if (isRemovedComplianceKey(input.requirementKey) || isHrOnlyComplianceKey(input.requirementKey)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This document is not collected from candidates." });
      }
      const req = await db.from("complianceRequirements").eq("key", input.requirementKey).first<ComplianceRequirements>();
      const resolved = req
        ? resolveComplianceRequirement(req)
        : resolveComplianceRequirement({ key: input.requirementKey, label: input.requirementKey });
      if (resolved.inputKind !== "text") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This item needs a file upload, not text." });
      }
      const summary = input.text.length > 80 ? `${input.text.slice(0, 77)}…` : input.text;
      try {
        await db.from("complianceDocuments").eq("id", doc.id).update({
          status: "uploaded",
          textValue: input.text,
          fileName: summary,
          fileKey: null,
          rejectionReason: null,
        });
      } catch {
        // text_value column missing until 0010 — still accept as uploaded with a text file name
        await db.from("complianceDocuments").eq("id", doc.id).update({
          status: "uploaded",
          fileName: `Text: ${summary}`,
          rejectionReason: null,
        });
      }
      return afterDocSubmitted({ app, candidate, doc, baseUrl: appUrl(ctx.req) });
    }),

  /** Single-request upload for small files; the portal now uses docUploadUrl + confirmDoc. */
  uploadDoc: publicQuery
    .input(z.object({
      token: z.string(), requirementKey: z.string().min(1).max(60),
      fileName: z.string().min(1).max(255),
      contentBase64: z.string().min(1).max(14_000_000),
    }))
    .mutation(async ({ input, ctx }) => {
      const { app, candidate, doc } = await docForUpload(input.token, input.requirementKey);
      const bytes = Uint8Array.from(Buffer.from(input.contentBase64, "base64"));
      if (bytes.length > MAX_DOC_BYTES) throw new TRPCError({ code: "BAD_REQUEST", message: TOO_LARGE });
      const mime = sniffDocument(bytes, input.fileName);
      if (!mime) throw new TRPCError({ code: "BAD_REQUEST", message: WRONG_TYPE });
      let key: string;
      try {
        ({ key } = await saveDocument(`candidate-${candidate.id}`, bytes, input.fileName, mime));
      } catch (err) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err instanceof Error ? err.message : "Upload failed." });
      }
      return recordUpload({ app, candidate, doc, fileName: input.fileName, key, baseUrl: appUrl(ctx.req) });
    }),

  acceptOffer: publicQuery
    .input(z.object({ token: z.string(), signatureName: z.string().min(2) }))
    .mutation(async ({ input, ctx }) => {
      const { app, candidate } = await appByToken(input.token);
      if (app.stage !== "offer_sent")
        throw new TRPCError({ code: "BAD_REQUEST", message: "There is no open offer for this application." });
      const offer = await db.from("offerLetters").eq("applicationId", app.id).order("id", "desc").first<OfferLetters>();
      if (!offer?.sentAt) throw new TRPCError({ code: "BAD_REQUEST", message: "Your offer letter has not been issued yet." });
      const ip = ctx.req.headers.get("x-forwarded-for") ?? "";
      await db.from("offerLetters").eq("id", offer.id).update({
        acceptedAt: new Date(), signatureName: input.signatureName, signatureIp: ip,
      });
      const history = [...((app.stageHistory as never[]) ?? []), {
        from: "offer_sent", to: "offer_accepted", actor: `Candidate (portal, signed as ${input.signatureName})`, at: new Date().toISOString(),
      }];
      await db.from("applications").eq("id", app.id).update({ stage: "offer_accepted", stageHistory: history as never });
      await enrolMandatoryOnline(candidate.id);
      await audit("Candidate (portal)", "offer_accepted", "applications", app.id);
      await notifyOfferAccepted(app, candidate, appUrl(ctx.req));
      return { ok: true };
    }),

  /** View / download a library send snapshot (exact file). */
  librarySendUrl: publicQuery
    .input(z.object({ token: z.string(), sendId: z.number() }))
    .mutation(async ({ input }) => {
      const { app } = await appByToken(input.token);
      const send = await db.from("candidateOfferSends").eq("id", input.sendId).first<CandidateOfferSends>();
      if (!send || Number(send.applicationId) !== Number(app.id) || send.status === "withdrawn") {
        throw new TRPCError({ code: "NOT_FOUND", message: "Document not found." });
      }
      await markSendViewed(Number(send.id), Number(app.id));
      return { url: await librarySendDownloadUrl(send), fileName: send.snapshotFileName };
    }),

  respondLibrarySend: publicQuery
    .input(z.object({
      token: z.string(),
      sendId: z.number(),
      accept: z.boolean(),
      signatureName: z.string().min(2).optional(),
      declineReason: z.string().trim().max(1000).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const { app, candidate } = await appByToken(input.token);
      const ip = ctx.req.headers.get("x-forwarded-for") ?? "";
      await respondToLibrarySend({
        sendId: input.sendId,
        applicationId: Number(app.id),
        accept: input.accept,
        signedName: input.signatureName,
        declineReason: input.declineReason,
        ip,
      });
      if (input.accept) {
        const send = await db.from("candidateOfferSends").eq("id", input.sendId).first<CandidateOfferSends>();
        if (send?.docType === "offer_letter") {
          await enrolMandatoryOnline(candidate.id);
          await notifyOfferAccepted(app, candidate, appUrl(ctx.req));
        }
      }
      return { ok: true };
    }),

  registerTraining: publicQuery
    .input(z.object({ token: z.string(), sessionId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const { app, candidate } = await appByToken(input.token);
      if (!["offer_accepted", "training_booked", "online_training_in_progress"].includes(app.stage))
        throw new TRPCError({ code: "BAD_REQUEST", message: "Training registration opens after you accept your offer." });
      const session = await db.from("trainingSessions").eq("id", input.sessionId).first<TrainingSessions>();
      if (!session) throw new TRPCError({ code: "NOT_FOUND" });
      const has = await db.from("trainingEnrolments")
        .eq("sessionId", session.id).eq("personType", "candidate")
        .eq("personId", candidate.id).first<TrainingEnrolments>();
      if (!has) {
        const mine = await db.from("trainingEnrolments").eq("personType", "candidate").eq("personId", candidate.id)
          .eq("status", "registered").many<TrainingEnrolments>();
        const mineIds = mine.filter((e) => e.sessionId != null).map((e) => e.sessionId!);
        const upcoming = mineIds.length
          ? (await db.from("trainingSessions").in("id", mineIds).many<TrainingSessions>()).filter((s) => new Date(s.endsAt).getTime() > Date.now())
          : [];
        if (upcoming.length) throw new TRPCError({ code: "CONFLICT", message: "You already have a place on an induction. Contact the office to change the date." });
        if (new Date(session.startsAt).getTime() <= Date.now()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "That session has already started. Please pick another date." });
        }
        const taken = await db.from("trainingEnrolments").eq("sessionId", session.id).count();
        if (session.capacity != null && taken >= session.capacity) {
          throw new TRPCError({ code: "CONFLICT", message: "That session is full. Please pick another date." });
        }
        await db.from("trainingEnrolments").insert({
          sessionId: session.id, courseId: session.courseId, personType: "candidate",
          personId: candidate.id, status: "registered",
        });
        const course = await db.from("trainingCourses").eq("id", session.courseId).first<TrainingCourses>();
        const name = `${candidate.firstName} ${candidate.lastName}`;
        await notifyRoles(["admin", "super_admin"], {
          type: "hr", title: `Induction booked — ${name}`,
          body: `${course?.title ?? "Training"}, ${sessionWhen(session)}.`,
          link: "/recruitment/training",
        });
        waitUntil(emailCandidate(Number(app.id), "training_booked", appUrl(ctx.req), {
          when: sessionWhen(session), where: sessionWhere(session), note: course?.title,
        }).catch(() => {}));
      }
      if (app.stage === "offer_accepted") {
        const history = [...((app.stageHistory as never[]) ?? []), {
          from: "offer_accepted", to: "training_booked", actor: "Candidate (portal)", at: new Date().toISOString(),
        }];
        await db.from("applications").eq("id", app.id).update({ stage: "training_booked", stageHistory: history as never });
      }
      await audit("Candidate (portal)", "training_registered", "applications", app.id, { sessionId: session.id });
      return { ok: true };
    }),

  markCourseComplete: publicQuery
    .input(z.object({ token: z.string(), courseId: z.number() }))
    .mutation(async ({ input, ctx }) => {
      const { app, candidate } = await appByToken(input.token);
      const e = await db.from("trainingEnrolments")
        .eq("courseId", input.courseId).eq("personType", "candidate")
        .eq("personId", candidate.id).first<TrainingEnrolments>();
      if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "You are not enrolled on this course." });
      const course = await db.from("trainingCourses").eq("id", input.courseId).first<TrainingCourses>();
      if (course?.type !== "online") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Classroom courses are signed off by the trainer." });
      }
      const completedAt = new Date();
      let expiresAt: string | null = null;
      if (course.renewEveryMonths) {
        const d = new Date(completedAt);
        d.setMonth(d.getMonth() + course.renewEveryMonths);
        expiresAt = d.toISOString().slice(0, 10);
      }
      await db.from("trainingEnrolments").eq("id", e.id).update({ status: "completed", completedAt, expiresAt });
      if (app.stage === "training_booked") {
        const history = [...((app.stageHistory as never[]) ?? []), {
          from: "training_booked", to: "online_training_in_progress", actor: "Candidate (portal)", at: new Date().toISOString(),
        }];
        await db.from("applications").eq("id", app.id).update({ stage: "online_training_in_progress", stageHistory: history as never });
      }
      // Online self-completion counts as a pass — email certificate + store for download.
      const refreshed = await db.from("trainingEnrolments").eq("id", e.id).first<TrainingEnrolments>();
      if (refreshed && !refreshed.outcome) {
        try {
          await recordTrainingOutcome({
            enrolment: refreshed,
            outcome: "pass",
            actor: "Candidate (portal)",
            baseUrl: appUrl(ctx.req),
          });
        } catch { /* completion still stands if PDF/email fails */ }
      }
      return { ok: true };
    }),
});

const APPLICATION_STAGE_ORDER = [
  "applied", "screened_out", "review", "shortlisted", "pre_interview_forms_sent",
  "pre_interview_forms_complete", "interview_booked", "interviewed", "approved",
  "compliance_docs_requested", "compliance_docs_complete", "offer_sent",
  "offer_accepted", "training_booked", "online_training_in_progress",
  "dbs_verified", "training_complete", "hired", "rejected", "withdrawn",
];
