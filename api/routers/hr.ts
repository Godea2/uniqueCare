import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createRouter, authedQuery, publicQuery } from "../middleware";
import { db } from "../db";
import {
  APPLICATION_STAGES,
  type ApplicationStage,
  type ApplicationForms,
  type ApplicationFormVersions,
  type Applications,
  type Candidates,
  type ComplianceDocuments,
  type ComplianceRequirements,
  type CrmContacts,
  type CvVersions,
  type DbsVerifications,
  type InterviewBookings,
  type InterviewScorecards,
  type InterviewSlots,
  type JobLinkSources,
  type JobPostings,
  type CandidateOfferSends,
  type OfferDocuments,
  type OfferLetters,
  type OutgoingDocuments,
  type PlanReviews,
  type PreInterviewForms,
  type References,
  type StaffProfiles,
  type StaffRole,
  type TrainingCourses,
  type TrainingEnrolments,
  type TrainingSessions,
} from "@db/schema";
import { getStaff, requireRole, audit, notify, notifyRoles, ruleEnabled, canUseApp, COMPLIANCE_MATRIX_ROLES } from "../util";
import type { TrpcContext } from "../context";
import { geocodePostcode } from "../lib/geo";
import { callAI } from "../ai/provider";
import { sendEmail } from "../lib/mailer";
import {
  cvDownloadUrl, cvTicketValid, cvUploadTarget, documentDownloadUrl, documentUploadTarget,
  inspectDocument, removeDocument, sniffDocument, readCv, removeCv, saveCv, sniffCv,
} from "../lib/cv-store";
import {
  buildExpiryDashboard, clearReminderState, runExpiryReminderJob,
} from "../lib/expiry-tracker";
import { appUrl, orgProfile, portalUrl } from "../lib/app-url";
import { jobRequirements, liveApplicationSchema, normaliseRequirements, syncJobForm } from "../lib/job-form";
import { syncStaffAvailabilityFromApplication } from "../lib/availability-sync";
import {
  ALLOW_PAST_INTERVIEW_SLOTS, complianceApplication, emailCandidate, emailCandidatesSlotsOpen, emailProposedInterviewTimes, emailSlotsOpenIfAny, inviteToInterviewStage,
  isOpenStage, pushStage, screenApplication, screenInBackground, slotAudience, slotStartsInFuture, supersedeOlderApplications,
} from "../lib/recruitment";
import {
  MIN_OFFERED_SLOTS, batchOverlaps, panelConflicts, slotCapacity, slotUiState, SLOT_STATE_LABEL,
} from "../lib/interview-slots";
import {
  complianceKeyTracksExpiry,
  isNonExpiringComplianceKey,
  isRemovedComplianceKey,
  resolveComplianceRequirement,
} from "../lib/compliance-docs";
import { archiveOfferOnHire, ensureOfferPdfStored, offerPdfDownloadUrl } from "../lib/offer-letter";
import { recordTrainingOutcome, trainingOutcomeDownloadUrl } from "../lib/training-outcome";
import {
  OUTGOING_KIND_LABEL, OUTGOING_KINDS, outgoingDocumentUrl, syncOutgoingFromSources,
} from "../lib/outgoing-docs";
import {
  validateSubmission, trippedKnockouts, suggestRequirementSetup, REQUIREMENT_ANSWER_TYPES,
  formSchemaDoc, type FormSchemaDoc, type FormAnswers,
} from "@contracts/form-schema";
import { extractCvText } from "../lib/cv-text";
import {
  emailInductionOpen, emailTrainer, inductionAudience, markAttendance, newRegisterToken, registerUrl, sessionAttendees,
} from "../lib/training";
import { waitUntil } from "@vercel/functions";
import { bumpWebsiteJobsCache } from "../lib/website-revalidate";
import { requestComplianceForApplication } from "../lib/compliance-request";
import {
  OFFER_APPROVED,
  OFFER_DRAFT,
  maybePrepareOfferAfterDocVerify,
  prepareOfferDraftIfReady,
  sendOfferLetterManual,
} from "../lib/offer-automation";
import { sendEmploymentContract } from "../lib/employment-contract";
import {
  MAX_OFFER_DOC_BYTES,
  activeDocsForJob,
  canSendOfferLetter,
  contractReadiness,
  listOfferDocuments,
  sendLibraryDocument,
  setDocumentRoles,
  sniffOfferUpload,
  withdrawLibrarySend,
} from "../lib/offer-documents";
import crypto from "crypto";

const RECRUITMENT_ROLES: StaffRole[] = ["super_admin", "admin", "team_leader", "interview_panel"];

const REAPPLY_AFTER_DAYS = 30;

const MAX_CV_BYTES = 10 * 1024 * 1024;
const CV_TOO_LARGE = "Your CV is larger than 10 MB.";
const CV_WRONG_TYPE = "Only PDF, DOC or DOCX files are accepted.";

async function openJobForUpload(slug: string): Promise<JobPostings> {
  const job = await db.from("jobPostings").eq("applySlug", slug).first<JobPostings>();
  if (!job || job.status !== "live" || !job.applyLinkEnabled) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "This vacancy is no longer accepting applications." });
  }
  return job;
}

/** Admins and Registered Managers may apply repeatedly to test the form: signed in, or applying with their staff email. */
async function isAdminApplicant(ctx: TrpcContext, email: string): Promise<boolean> {
  const staff = await db.from("staffProfiles").isNull("deletedAt").many<StaffProfiles>();
  return staff.some((s) =>
    canUseApp(s) &&
    ["admin", "super_admin"].includes(s.homeRole ?? s.role) &&
    ((!!ctx.user && s.userId === ctx.user.id) || (!!email && s.email?.trim().toLowerCase() === email)));
}

const token = () => crypto.randomBytes(24).toString("hex");
const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
const newApplySlug = (title: string) => `${slugify(title).slice(0, 60)}-${crypto.randomBytes(4).toString("hex").slice(0, 6)}`;

const requirementInput = z.object({
  key: z.string().optional(), label: z.string().max(200), weight: z.number().min(0).max(100),
  type: z.string().optional(), required: z.boolean(),
  answerType: z.enum(REQUIREMENT_ANSWER_TYPES).optional(),
  question: z.string().max(300).optional(),
  options: z.array(z.object({ value: z.string().max(60).optional(), label: z.string().max(200) })).max(20).optional(),
  accepted: z.array(z.string().max(60)).max(20).optional(),
});

const jobInput = z.object({
  title: z.string().trim().min(3).max(200), location: z.string().trim().min(2).max(200),
  postcode: z.string().trim().max(10).optional(),
  salaryText: z.string().trim().max(120).optional(),
  employmentType: z.enum(["full_time", "part_time", "zero_hours", "bank"]),
  descriptionMd: z.string().trim().min(10).max(20000),
  requirements: z.array(requirementInput).max(20),
  screeningThreshold: z.number().min(50).max(100).default(85),
  closesAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).or(z.literal("")).optional(),
  formTemplateId: z.number().optional(),
});

const aiRequirementsSchema = z.object({
  requirements: z.array(z.object({
    key: z.string().regex(/^[a-z][a-z0-9_]*$/),
    label: z.string(),
    weight: z.number().min(1).max(40),
    required: z.boolean(),
    rationale: z.string().optional(),
  })).min(1).max(12),
});

export const hrRouter = createRouter({
  // ── Job postings ──
  jobs: authedQuery.query(async () => {
    const jobs = await db.from("jobPostings").order("createdAt", "desc").many<JobPostings>();
    const sources = await db.from("jobLinkSources").many<JobLinkSources>();
    const apps = await db.from("applications").many<Applications>();
    const forms = await db.from("applicationForms").many<ApplicationForms>();
    return jobs.map((j) => {
      const form = forms.find((f) => f.jobPostingId === j.id);
      const jobApps = apps.filter((a) => a.jobPostingId === j.id);
      const bySource: Record<string, number> = {};
      for (const a of jobApps) {
        const key = a.sourceChannel ?? "direct";
        bySource[key] = (bySource[key] ?? 0) + 1;
      }
      return {
        ...j,
        linkSources: sources.filter((s) => s.jobPostingId === j.id),
        formTemplateId: form?.templateId ?? null,
        applicationCount: jobApps.length,
        applicationsBySource: bySource,
      };
    });
  }),

  createJob: authedQuery
    .input(jobInput)
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const { requirements, formTemplateId, ...fields } = input;
      const slug = slugify(input.title) + "-" + token().slice(0, 6);
      const [jobRow] = await db.from("jobPostings").insert<JobPostings>({
        ...fields, closesAt: fields.closesAt || null, requirements: normaliseRequirements(requirements) as never,
        publicSlug: slug, status: "draft",
        applySlug: newApplySlug(input.title), applyLinkEnabled: true, applyLinkCreatedAt: new Date(),
      });
      const job = (await db.from("jobPostings").eq("id", jobRow.id).first<JobPostings>())!;
      await syncJobForm(job, { by: sc.staff.fullName, publish: true, templateId: formTemplateId ?? null });
      await audit(sc.staff.fullName, "job_created", "job_postings", job.id, { title: input.title });
      bumpWebsiteJobsCache([`/careers/jobs/${slug}`]);
      return { id: job.id, slug };
    }),

  /** Edit a job. Requirement changes flow straight into the application form candidates see. */
  updateJob: authedQuery
    .input(jobInput.extend({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const { id, requirements, formTemplateId, ...fields } = input;
      const existing = await db.from("jobPostings").eq("id", id).first<JobPostings>();
      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Job not found" });
      const reqs = normaliseRequirements(requirements);
      if (existing.status === "live" && reqs.length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A live job needs at least one screening requirement." });
      }
      await db.from("jobPostings").eq("id", id).update({
        ...fields, closesAt: fields.closesAt || null, requirements: reqs as never,
      });
      const job = (await db.from("jobPostings").eq("id", id).first<JobPostings>())!;
      const form = await db.from("applicationForms").eq("jobPostingId", id).first<ApplicationForms>();
      const switchTemplate = formTemplateId != null && formTemplateId !== form?.templateId;
      await syncJobForm(job, {
        by: sc.staff.fullName,
        publish: job.status === "live" || !form?.publishedVersionId || switchTemplate,
        templateId: switchTemplate ? formTemplateId : null,
      });
      await audit(sc.staff.fullName, "job_updated", "job_postings", id, { title: input.title });
      bumpWebsiteJobsCache(job.publicSlug ? [`/careers/jobs/${job.publicSlug}`] : []);
      return { ok: true };
    }),

  setJobStatus: authedQuery
    .input(z.object({ id: z.number(), status: z.enum(["draft", "live", "closed"]) }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const job = await db.from("jobPostings").eq("id", input.id).first<JobPostings>();
      if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "Job not found" });
      if (input.status === "live") {
        if (jobRequirements(job).length === 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Add at least one screening requirement before going live. Screening scores candidates against them.",
          });
        }
        await syncJobForm(job, { by: sc.staff.fullName, publish: true });
      }
      await db.from("jobPostings").eq("id", input.id).update({ status: input.status });
      await audit(sc.staff.fullName, `job_${input.status}`, "job_postings", input.id);
      bumpWebsiteJobsCache(job.publicSlug ? [`/careers/jobs/${job.publicSlug}`] : []);
      return { ok: true };
    }),

  // ── Application link management (B1) ──
  setApplyLinkEnabled: authedQuery
    .input(z.object({ jobId: z.number(), enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const job = await db.from("jobPostings").eq("id", input.jobId).first<JobPostings>();
      await db.from("jobPostings").eq("id", input.jobId).update({ applyLinkEnabled: input.enabled });
      await audit(sc.staff.fullName, input.enabled ? "apply_link_enabled" : "apply_link_disabled", "job_postings", input.jobId);
      bumpWebsiteJobsCache(job?.publicSlug ? [`/careers/jobs/${job.publicSlug}`] : []);
      return { ok: true };
    }),

  regenerateApplyLink: authedQuery
    .input(z.object({ jobId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const job = await db.from("jobPostings").eq("id", input.jobId).first<JobPostings>();
      if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "Job not found" });
      const applySlug = newApplySlug(job.title);
      await db.from("jobPostings").eq("id", input.jobId).update({ applySlug, applyLinkCreatedAt: new Date(), applyLinkEnabled: true });
      await audit(sc.staff.fullName, "apply_link_regenerated", "job_postings", input.jobId);
      bumpWebsiteJobsCache(job.publicSlug ? [`/careers/jobs/${job.publicSlug}`] : []);
      return { applySlug };
    }),

  addLinkSource: authedQuery
    .input(z.object({ jobId: z.number(), label: z.string().min(2).max(120) }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const slug = slugify(input.label).slice(0, 80) || "source";
      const dup = await db.from("jobLinkSources").eq("jobPostingId", input.jobId).eq("slug", slug).first<JobLinkSources>();
      if (dup) throw new TRPCError({ code: "CONFLICT", message: `A tracked link called “${input.label}” already exists for this job.` });
      const [row] = await db.from("jobLinkSources").insert<JobLinkSources>({
        jobPostingId: input.jobId, label: input.label, slug, createdBy: sc.staff.fullName,
      });
      await audit(sc.staff.fullName, "link_source_added", "job_postings", input.jobId, { label: input.label });
      return { id: row.id, slug };
    }),

  removeLinkSource: authedQuery
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      await db.from("jobLinkSources").eq("id", input.id).delete();
      await audit(sc.staff.fullName, "link_source_removed", "job_link_sources", input.id);
      return { ok: true };
    }),

  // ── Public careers ──
  publicJobs: publicQuery.query(async () => {
    const { listPublicLiveJobs } = await import("../lib/public-jobs");
    return listPublicLiveJobs();
  }),

  /** Public application page data: job header + published form schema. Never 404s a closed link. */
  publicApplyInfo: publicQuery
    .input(z.object({ slug: z.string(), src: z.string().optional() }))
    .query(async ({ input }) => {
      const job = await db.from("jobPostings").eq("applySlug", input.slug).first<JobPostings>();
      if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "This link is not valid" });
      const closed =
        job.status !== "live" ||
        !job.applyLinkEnabled ||
        (job.closesAt != null && String(job.closesAt) < new Date().toISOString().slice(0, 10));
      // validate tracked source label if provided
      let sourceLabel: string | null = null;
      if (input.src) {
        const src = await db.from("jobLinkSources").eq("jobPostingId", job.id).eq("slug", input.src).first<JobLinkSources>();
        if (src) sourceLabel = src.slug;
      }
      if (closed) {
        return {
          state: "closed" as const,
          job: { title: job.title, location: job.location },
          sourceLabel,
        };
      }
      const { schema, versionId: formVersionId } = await liveApplicationSchema(job);
      return {
        state: "open" as const,
        job: {
          title: job.title, location: job.location, salaryText: job.salaryText,
          employmentType: job.employmentType, descriptionMd: job.descriptionMd, closesAt: job.closesAt,
        },
        schema,
        formVersionId,
        sourceLabel,
        turnstileSiteKey: process.env.TURNSTILE_SITE_KEY ?? null,
      };
    }),

  /** Step 1 of a CV upload: a one-time storage link the browser PUTs the file to. */
  cvUploadUrl: publicQuery
    .input(z.object({ slug: z.string(), fileName: z.string().min(1).max(255) }))
    .mutation(async ({ input }) => {
      await openJobForUpload(input.slug);
      if (!/\.(pdf|docx?)$/i.test(input.fileName)) throw new TRPCError({ code: "BAD_REQUEST", message: CV_WRONG_TYPE });
      try {
        return await cvUploadTarget(input.fileName);
      } catch (err) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err instanceof Error ? err.message : "We could not prepare your upload." });
      }
    }),

  /** Step 2: check the uploaded CV (size, real PDF/Word file) and read its text for screening. */
  confirmCv: publicQuery
    .input(z.object({ slug: z.string(), key: z.string().min(1).max(300), ticket: z.string().min(1).max(100), fileName: z.string().min(1).max(255) }))
    .mutation(async ({ input }) => {
      await openJobForUpload(input.slug);
      if (!input.key.startsWith("apply/") || !cvTicketValid(input.key, input.ticket)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This upload could not be matched. Please choose the file again." });
      }
      const bytes = await readCv(input.key);
      if (!bytes) throw new TRPCError({ code: "BAD_REQUEST", message: "We didn't receive your file. Please try again." });
      const problem = bytes.length > MAX_CV_BYTES ? CV_TOO_LARGE : null;
      const mime = problem ? null : sniffCv(bytes, input.fileName);
      if (!mime) {
        await removeCv(input.key);
        throw new TRPCError({ code: "BAD_REQUEST", message: problem ?? CV_WRONG_TYPE });
      }
      const { text, readable } = await extractCvText(bytes, input.fileName);
      return {
        key: input.key, fileName: input.fileName, size: bytes.length, mimeType: mime,
        extractedText: text, readable,
      };
    }),

  /** Older one-step CV upload (base64 through the API, so only small files fit). Kept for open tabs. */
  uploadCv: publicQuery
    .input(z.object({
      slug: z.string(),
      fileName: z.string().min(1).max(255),
      contentBase64: z.string().max(14_000_000), // ~10 MB binary as base64
    }))
    .mutation(async ({ input }) => {
      await openJobForUpload(input.slug);
      const bytes = Uint8Array.from(Buffer.from(input.contentBase64, "base64"));
      if (bytes.length > MAX_CV_BYTES) throw new TRPCError({ code: "BAD_REQUEST", message: CV_TOO_LARGE });
      const mime = sniffCv(bytes, input.fileName);
      if (!mime) throw new TRPCError({ code: "BAD_REQUEST", message: CV_WRONG_TYPE });
      let saved: { key: string };
      try {
        saved = await saveCv(bytes, input.fileName, mime);
      } catch (err) {
        const message = err instanceof Error ? err.message : "We could not store your CV. Please try again.";
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message });
      }
      const { text, readable } = await extractCvText(bytes, input.fileName);
      return {
        key: saved.key, fileName: input.fileName, size: bytes.length, mimeType: mime,
        extractedText: text, readable,
      };
    }),

  submitApplication: publicQuery
    .input(z.object({
      slug: z.string(),
      src: z.string().optional(),
      answers: z.record(z.string(), z.unknown()),
      cv: z.object({ key: z.string(), fileName: z.string(), size: z.number(), mimeType: z.string(), extractedText: z.string(), readable: z.boolean() }),
      /** Honeypot — must stay empty. */
      website: z.string().max(0).optional(),
      turnstileToken: z.string().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const job = await db.from("jobPostings").eq("applySlug", input.slug).first<JobPostings>();
      if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "This link is not valid" });
      const closed =
        job.status !== "live" || !job.applyLinkEnabled ||
        (job.closesAt != null && String(job.closesAt) < new Date().toISOString().slice(0, 10));
      if (closed) throw new TRPCError({ code: "BAD_REQUEST", message: "This vacancy is now closed." });

      // Cloudflare Turnstile (invisible) — enforced when keys are configured
      if (process.env.TURNSTILE_SECRET_KEY) {
        if (!input.turnstileToken) throw new TRPCError({ code: "BAD_REQUEST", message: "Spam check failed. Please try again." });
        const ip = ctx.req?.headers.get("cf-connecting-ip") ?? ctx.req?.headers.get("x-forwarded-for") ?? "";
        const vr = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret: process.env.TURNSTILE_SECRET_KEY, response: input.turnstileToken, remoteip: ip }),
        });
        const vres = (await vr.json()) as { success: boolean };
        if (!vres.success) throw new TRPCError({ code: "BAD_REQUEST", message: "Spam check failed. Please try again." });
      }

      const applicantIsAdmin = await isAdminApplicant(ctx, String(input.answers.email ?? "").trim().toLowerCase());

      // Rate limit: 5 submissions per IP per hour
      const ip = (ctx.req?.headers.get("cf-connecting-ip") ?? ctx.req?.headers.get("x-forwarded-for")?.split(",")[0] ?? "unknown").trim();
      const since = new Date(Date.now() - 3600_000);
      const recent = await db.from("rateLimitEvents").eq("bucket", "apply").eq("rlKey", ip).gt("createdAt", since).count();
      if (recent >= 5 && !applicantIsAdmin) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many submissions from this connection. Please try again later." });
      }
      // Load the SAME published schema the renderer used and validate server-side
      const { schema, versionId: formVersionId } = await liveApplicationSchema(job);
      const answers = { ...(input.answers as FormAnswers) };
      // The CV travels as a dedicated upload payload; inject it so schema-required validation still applies.
      if (input.cv?.key) answers.cv_upload = { key: input.cv.key, fileName: input.cv.fileName, size: input.cv.size };
      const errors = validateSubmission(schema, answers);
      if (Object.keys(errors).length > 0) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Please check your answers: ${Object.values(errors)[0]}`,
        });
      }
      await db.from("rateLimitEvents").insert({ bucket: "apply", rlKey: ip });

      const firstName = String(answers.first_name ?? "").trim();
      const lastName = String(answers.last_name ?? "").trim();
      const email = String(answers.email ?? "").trim().toLowerCase();
      const phone = String(answers.mobile ?? "").trim();
      const postcode = String(answers.postcode ?? "").trim();
      const rtwMap: Record<string, string> = { yes: "British citizen / settled", sponsorship: "Needs sponsorship", no: "No right to work" };
      const rtw = rtwMap[String(answers.right_to_work ?? "")] ?? String(answers.right_to_work ?? "");

      // tracked source
      let sourceChannel = "direct";
      if (input.src) {
        const src = await db.from("jobLinkSources").eq("jobPostingId", job.id).eq("slug", input.src).first<JobLinkSources>();
        if (src) sourceChannel = src.slug;
      }

      // One live application per person per job, and a new one at most every 30 days.
      // Admins are exempt so they can test the form; their older application for the job is closed below.
      let cand = await db.from("candidates").eq("email", email).first<Candidates>();
      if (cand && !applicantIsAdmin) {
        const previous = await db.from("applications").eq("candidateId", cand.id).eq("jobPostingId", job.id)
          .order("createdAt", "desc").first<Applications>();
        if (previous && isOpenStage(previous.stage)) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `You already have an application for ${job.title} in progress. You can follow it, complete forms and book your interview in your candidate portal, using the link in your confirmation email.`,
          });
        }
        const appliedAt = previous?.createdAt ? new Date(previous.createdAt) : null;
        if (appliedAt && Date.now() - appliedAt.getTime() < REAPPLY_AFTER_DAYS * 86_400_000) {
          const again = new Date(appliedAt.getTime() + REAPPLY_AFTER_DAYS * 86_400_000);
          const fmt = (d: Date) => d.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London" });
          throw new TRPCError({
            code: "CONFLICT",
            message: `You applied for ${job.title} on ${fmt(appliedAt)}. You can apply again from ${fmt(again)}. To follow your application, use the candidate portal link in your confirmation email.`,
          });
        }
      }
      if (cand) {
        await db.from("candidates").eq("id", cand.id).update({
          firstName, lastName, phone, postcode,
          rightToWorkStatus: rtw,
          hasDrivingLicence: answers.driving_licence === "yes",
          hasVehicle: answers.own_car === "yes",
        });
      } else {
        const [created] = await db.from("candidates").insert<Candidates>({
          firstName, lastName, email, phone, postcode,
          rightToWorkStatus: rtw,
          hasDrivingLicence: answers.driving_licence === "yes",
          hasVehicle: answers.own_car === "yes",
          sourceChannel,
        });
        cand = created;
      }

      const knockoutHits = trippedKnockouts(schema, answers);

      const [ar] = await db.from("applications").insert<Applications>({
        jobPostingId: job.id, candidateId: cand.id,
        cvText: input.cv.extractedText || null,
        cvFileName: input.cv.fileName, cvFileKey: input.cv.key,
        cvUnreadable: !input.cv.readable,
        answers: answers as never,
        formVersionId,
        sourceChannel,
        stage: "applied",
        stageHistory: [{ from: null, to: "applied", actor: "Candidate (self-service)", at: new Date().toISOString() }] as never,
        portalToken: token(),
      });
      const appId = Number(ar.id);
      const portalTokenValue = (await db.from("applications").eq("id", appId).first<Applications>())!.portalToken;
      await db.from("cvVersions").insert({
        applicationId: appId, fileKey: input.cv.key, fileName: input.cv.fileName,
        sizeBytes: input.cv.size, mimeType: input.cv.mimeType,
        extractedText: input.cv.extractedText || null,
        extractStatus: input.cv.readable ? "ok" : "unreadable",
      });
      const replaced = await supersedeOlderApplications(Number(cand.id), Number(job.id), appId);
      await audit("System", "application_received", "applications", appId, {
        job: job.title, source: sourceChannel, ...(applicantIsAdmin ? { adminTest: true } : {}),
        ...(replaced.length ? { replaced } : {}),
      });

      const flags: string[] = [...knockoutHits.map((h) => `Knockout: ${h.message}`)];
      if (!input.cv.readable && !input.cv.fileName.toLowerCase().endsWith(".pdf")) flags.push("CV could not be read — check it manually");
      if (flags.length) {
        await db.from("applications").eq("id", appId).update({ aiFlags: flags as never });
      }

      // link / create CRM contact
      const existingContact = await db.from("crmContacts").eq("email", email).first<CrmContacts>();
      if (!existingContact) {
        await db.from("crmContacts").insert({
          contactType: "candidate", firstName, lastName,
          email, phone, postcode,
          linkedCandidateId: cand.id, lifecycleStage: "n_a", source: sourceChannel,
        });
      }
      await db.from("interactions").insert({
        type: "web_form", direction: "inbound", subject: `Application: ${job.title}`,
        body: `${firstName} ${lastName} applied via ${sourceChannel}.`,
        occurredAt: new Date(), loggedBy: "System", outcome: "application_received",
      });
      const canScreen = jobRequirements(job).length > 0 && await ruleEnabled("application_submitted");
      await notifyRoles(["admin", "super_admin"], {
        type: "hr", title: `New application — ${firstName} ${lastName}`,
        body: `Applied for ${job.title} (${sourceChannel}).${canScreen ? " Screening is running now." : ""}`,
        link: `/recruitment/pipeline/${appId}`,
      });
      const base = appUrl(ctx.req);
      const org = await orgProfile();
      await sendEmail({
        to: email,
        subject: `Your application — ${job.title} at ${org.name}`,
        body: `Dear ${firstName},\n\nThank you for applying to ${org.name}. We have received your application and our team will review it shortly.\n\nRole: ${job.title}${job.location ? `\nLocation: ${job.location}` : ""}\n\nYou can track your application, complete forms and book interviews in your candidate portal:\n${portalUrl(base, portalTokenValue)}\n\n${org.signOff}`,
        kind: "application_confirmation",
        relatedType: "application",
        relatedId: appId,
      });
      if (canScreen) waitUntil(screenInBackground(appId, base));
      return { applicationId: appId, portalToken: portalTokenValue };
    }),

  // ── Applications / pipeline ──
  pipeline: authedQuery
    .input(z.object({ jobId: z.number().optional() }))
    .query(async ({ ctx, input }) => {
      requireRole(await getStaff(ctx), ...RECRUITMENT_ROLES);
      const all = await db.from("applications").order("createdAt", "desc").many<Applications>();
      const apps = input.jobId ? all.filter((a) => Number(a.jobPostingId) === input.jobId) : all;
      const cands = await db.from("candidates").many<Candidates>();
      const jobs = await db.from("jobPostings").many<JobPostings>();
      const jobTitle = (id: number) => jobs.find((j) => j.id === id)?.title ?? "another job";
      return apps.map((a) => ({
        ...a,
        candidate: cands.find((c) => c.id === a.candidateId),
        job: jobs.find((j) => j.id === a.jobPostingId),
        /** The same person's other live applications, so a second card reads as another job, not a duplicate. */
        otherOpenJobs: isOpenStage(a.stage)
          ? all.filter((o) => o.candidateId === a.candidateId && o.id !== a.id && isOpenStage(o.stage) && o.jobPostingId !== a.jobPostingId)
            .map((o) => jobTitle(Number(o.jobPostingId)))
          : [],
      }));
    }),

  applicationDetail: authedQuery
    .input(z.object({ id: z.number() }))
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, ...RECRUITMENT_ROLES);
      const app = await db.from("applications").eq("id", input.id).first<Applications>();
      if (!app) throw new TRPCError({ code: "NOT_FOUND" });
      const candidate = (await db.from("candidates").eq("id", app.candidateId).first<Candidates>())!;
      const job = (await db.from("jobPostings").eq("id", app.jobPostingId).first<JobPostings>())!;
      const form = await db.from("preInterviewForms").eq("applicationId", app.id).first<PreInterviewForms>() ?? null;
      const booking = await db.from("interviewBookings").eq("applicationId", app.id).eq("status", "booked").first<InterviewBookings>() ?? null;
      const slot = booking ? (await db.from("interviewSlots").eq("id", booking.slotId).first<InterviewSlots>())! : null;
      const allBookings = await db.from("interviewBookings").eq("status", "booked").many<InterviewBookings>();
      const allSlots = await db.from("interviewSlots").order("startsAt", "asc").many<InterviewSlots>();
      const jobSlots = allSlots
        .filter((s) => s.jobPostingId == null || Number(s.jobPostingId) === Number(app.jobPostingId))
        // Shared pool OR this candidate's private proposed times (never another candidate's)
        .filter((s) => s.applicationId == null || Number(s.applicationId) === Number(app.id))
        .filter((s) => ALLOW_PAST_INTERVIEW_SLOTS || new Date(s.startsAt).getTime() > Date.now() || Number(s.id) === Number(slot?.id));
      const offeredSlots = jobSlots.map((s) => {
        const bookedCount = allBookings.filter((b) => Number(b.slotId) === Number(s.id)).length;
        const capacity = slotCapacity(s);
        const state = slotUiState({
          slotId: Number(s.id), capacity, bookedCount,
          myBookedSlotId: booking ? Number(booking.slotId) : null,
        });
        return {
          id: Number(s.id), startsAt: s.startsAt, endsAt: s.endsAt,
          locationText: s.locationText, capacity, bookedCount, state,
          stateLabel: SLOT_STATE_LABEL[state],
          applicationId: s.applicationId != null ? Number(s.applicationId) : null,
        };
      });
      const proposedSlots = offeredSlots.filter((s) => s.applicationId === Number(app.id));
      const myScorecard = await db.from("interviewScorecards").eq("applicationId", app.id).eq("panelMemberId", sc.staff.id).first<InterviewScorecards>() ?? null;
      // hide other panel members' scores until I've submitted mine (interview_panel role)
      let scorecards = await db.from("interviewScorecards").eq("applicationId", app.id).many<InterviewScorecards>();
      const allScorecards = scorecards;
      if (sc.staff.role === "interview_panel" && !myScorecard) scorecards = [];
      const docsRaw = await db.from("complianceDocuments").eq("ownerType", "candidate").eq("ownerId", app.candidateId).many<ComplianceDocuments>();
      const complianceReqs = await db.from("complianceRequirements").many<ComplianceRequirements>();
      const docs = docsRaw
        .filter((d) => d.status !== "cancelled" && !isRemovedComplianceKey(d.requirementKey))
        .map((d) => {
          const raw = complianceReqs.find((r) => r.key === d.requirementKey);
          const requirement = raw
            ? resolveComplianceRequirement(raw)
            : resolveComplianceRequirement({ key: d.requirementKey, label: d.requirementKey.replace(/_/g, " ") });
          return {
            ...d,
            requirement: {
              ...requirement,
              tracksExpiry: complianceKeyTracksExpiry(d.requirementKey),
            },
          };
        });
      const refs = await db.from("references").eq("applicationId", app.id).many<References>();
      const offer = await db.from("offerLetters").eq("applicationId", app.id).order("id", "desc").first<OfferLetters>() ?? null;
      const librarySends = await db.from("candidateOfferSends").eq("applicationId", app.id).order("id", "desc").many<CandidateOfferSends>();
      const contractGate = await contractReadiness(app);
      const enrolments = await db.from("trainingEnrolments").eq("personType", "candidate").eq("personId", app.candidateId).many<TrainingEnrolments>();
      const courses = await db.from("trainingCourses").many<TrainingCourses>();
      const trainSessions = await db.from("trainingSessions").many<TrainingSessions>();
      const panel = await db.from("staffProfiles").many<StaffProfiles>();
      const cvs = await db.from("cvVersions").eq("applicationId", app.id).order("createdAt", "desc").many<CvVersions>();
      // Published form schema the applicant answered (for labelled answer display)
      let formSchema: FormSchemaDoc | null = null;
      if (app.formVersionId) {
        const ver = await db.from("applicationFormVersions").eq("id", app.formVersionId).first<ApplicationFormVersions>();
        const parsed = ver ? formSchemaDoc.safeParse(ver.schemaJson) : null;
        if (parsed?.success) formSchema = parsed.data;
      }
      return {
        application: app, candidate, job, form, booking, slot, offeredSlots, proposedSlots,
        scorecards, allScorecardsCount: allScorecards.length,
        myScorecard, docs, references: refs, offer, librarySends, contractGate,
        canSendOfferLetter: canSendOfferLetter(app.stage),
        panel, cvVersions: cvs, formSchema,
        enrolments: enrolments.map((e) => {
          const course = courses.find((c) => Number(c.id) === Number(e.courseId)) ?? null;
          const session = e.sessionId
            ? trainSessions.find((s) => Number(s.id) === Number(e.sessionId)) ?? null
            : null;
          const delivery = session?.delivery
            ?? (course && (course.type === "online" ? "online" : "in_person"));
          return {
            ...e,
            course,
            session: session
              ? {
                  id: Number(session.id),
                  startsAt: session.startsAt,
                  endsAt: session.endsAt,
                  location: session.location,
                  delivery: session.delivery ?? delivery,
                  meetingUrl: session.meetingUrl ?? null,
                  trainerName: session.trainerName,
                }
              : null,
            delivery,
            courseUrl: course?.courseUrl ?? null,
          };
        }),
        myStaffId: sc.staff.id, myRole: sc.staff.role,
      };
    }),

  /** Short-lived URL to render/download an uploaded CV (admin only). */
  cvUrl: authedQuery
    .input(z.object({ applicationId: z.number(), key: z.string() }))
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin", "team_leader");
      // verify the key belongs to this application
      const row = await db.from("cvVersions").eq("applicationId", input.applicationId).eq("fileKey", input.key).first<CvVersions>();
      const app = await db.from("applications").eq("id", input.applicationId).first<Applications>();
      if (!row && app?.cvFileKey !== input.key) throw new TRPCError({ code: "NOT_FOUND", message: "CV not found" });
      const url = await cvDownloadUrl(input.key);
      return { url };
    }),

  moveStage: authedQuery
    .input(z.object({
      applicationId: z.number(), to: z.enum(APPLICATION_STAGES),
      reason: z.string().optional(), override: z.boolean().default(false),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      if (input.override && !input.reason) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "An override requires a reason." });
      }
      if (input.to === "interview_booked") {
        const booking = await db.from("interviewBookings").eq("applicationId", input.applicationId).eq("status", "booked").first<InterviewBookings>();
        if (!booking) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "No interview time is booked for this candidate yet. They choose one in their candidate portal once interview slots are open, and the stage moves to Interview booked by itself.",
          });
        }
      }
      if (input.to === "rejected" || input.to === "screened_out") {
        if (!input.reason) throw new TRPCError({ code: "BAD_REQUEST", message: "A rejection/screen-out reason is required." });
        await db.from("applications").eq("id", input.applicationId).update({ rejectionReason: input.reason });
      }
      await pushStage(input.applicationId, input.to, sc.staff.fullName, input.reason, input.override);
      const base = appUrl(ctx.req);
      let inviteEmail: { delivered: boolean; error?: string; portalPath?: string | null } | undefined;
      if (input.to === "shortlisted" || input.to === "pre_interview_forms_sent") {
        inviteEmail = await inviteToInterviewStage(input.applicationId, "System (automation)", base);
      }
      // Approve after interview → automatically request compliance docs + email candidate.
      // Offer letter is NOT sent here — it fires when every required doc is verified.
      if (input.to === "approved") {
        waitUntil(
          requestComplianceForApplication({
            applicationId: input.applicationId,
            actorName: sc.staff.fullName,
            baseUrl: base,
          }).catch(() => {}),
        );
      }
      if (input.to === "rejected" || input.to === "screened_out" || input.to === "withdrawn") {
        await db.from("interviewBookings").eq("applicationId", input.applicationId).eq("status", "booked").update({ status: "cancelled" });
      }
      if (input.to === "rejected" || input.to === "screened_out") {
        await emailCandidate(input.applicationId, "unsuccessful", base);
      }
      if (input.to === "pre_interview_forms_complete") {
        const moved = await db.from("applications").eq("id", input.applicationId).first<Applications>();
        if (moved) await emailSlotsOpenIfAny(moved, base).catch(() => {});
      }
      return {
        ok: true as const,
        inviteEmail: inviteEmail
          ? {
              delivered: inviteEmail.delivered,
              error: inviteEmail.error,
              portalPath: inviteEmail.portalPath ?? null,
            }
          : undefined,
      };
    }),

  /** Re-send the pre-interview form / book-interview portal email. */
  resendInterviewInvite: authedQuery
    .input(z.object({ applicationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const app = await db.from("applications").eq("id", input.applicationId).first<Applications>();
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "Application not found." });
      const allowed = ["shortlisted", "pre_interview_forms_sent", "pre_interview_forms_complete", "interview_booked"];
      if (!allowed.includes(app.stage)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Interview invite can only be resent while the candidate is in the form / interview booking stages.",
        });
      }
      const result = await inviteToInterviewStage(input.applicationId, sc.staff.fullName, appUrl(ctx.req), { force: true });
      if (!result.delivered) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: result.error
            ? `Invite saved to outbox but not delivered: ${result.error}. Fix SMTP (outbound is likely disabled on the mailbox), then retry from Settings → Email outbox.`
            : "Invite was queued but not delivered. Check Settings → Email outbox and SMTP.",
        });
      }
      return { ok: true as const, portalPath: result.portalPath };
    }),

  /** AI: suggest weighted screening requirements from the job description (admin reviews before Live). */
  extractRequirementsFromJD: authedQuery
    .input(z.object({ jobId: z.number().optional(), title: z.string(), descriptionMd: z.string().min(10) }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const result = await callAI({
        feature: "extractRequirementsFromJD", promptVersion: "1.0", schema: aiRequirementsSchema, temperature: 0.2,
        validate: (r) => r.requirements.length > 0,
        system: `You extract screening requirements from job descriptions for a UK care provider. The role may be front-line care or an office, management or support role — use only what the description asks for. Return strict JSON only.`,
        user: `Job title: ${input.title}\n\nJob description:\n${input.descriptionMd.slice(0, 6000)}\n\nExtract 4-8 screenable requirements. For each: key (lowercase_snake), label (short, reviewable by a human), weight (1-40, importance), required (true only for genuine must-haves such as right to work), rationale. Weights should sum to roughly 100.`,
      });
      const reqs = result.requirements.map((r) => ({
        key: r.key, label: r.label, weight: r.weight, type: "scored", required: r.required, ...suggestRequirementSetup(r.label),
      }));
      if (input.jobId) {
        await audit(sc.staff.fullName, "ai_requirements_suggested", "job_postings", input.jobId, { count: reqs.length });
      }
      return { requirements: reqs };
    }),

  // ── AI screening ──
  runScreening: authedQuery
    .input(z.object({ applicationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin", "team_leader");
      return screenApplication(input.applicationId, sc.staff.fullName, appUrl(ctx.req));
    }),

  bulkScreenOut: authedQuery
    .input(z.object({ applicationIds: z.array(z.number()).min(1), reason: z.string().min(3) }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const base = appUrl(ctx.req);
      for (const id of input.applicationIds) {
        await db.from("applications").eq("id", id).update({ rejectionReason: input.reason });
        await pushStage(id, "screened_out", sc.staff.fullName, input.reason);
        await emailCandidate(id, "unsuccessful", base);
      }
      return { ok: true, count: input.applicationIds.length };
    }),
});

// ── Exported as a second router merged in router.ts ──
export const hrRouter2 = createRouter({
  // ── Interviews ──
  slots: authedQuery.query(async () => {
    const slots = await db.from("interviewSlots").order("startsAt", "asc").many<InterviewSlots>();
    const bookings = await db.from("interviewBookings").eq("status", "booked").many<InterviewBookings>();
    const staff = await db.from("staffProfiles").many<StaffProfiles>();
    return slots.map((sl) => {
      const bookedCount = bookings.filter((b) => Number(b.slotId) === Number(sl.id)).length;
      const capacity = slotCapacity(sl);
      const past = !slotStartsInFuture(sl.startsAt);
      const state = past ? "booked" as const : slotUiState({ slotId: Number(sl.id), capacity, bookedCount, myBookedSlotId: null });
      return {
        ...sl,
        bookedCount,
        capacity,
        past,
        state: past ? "closed" as const : state,
        stateLabel: past ? "Past" : SLOT_STATE_LABEL[state],
        panel: staff.filter((s2) => ((sl.panelMemberIds as number[]) ?? []).includes(Number(s2.id))).map((p) => p.fullName),
      };
    });
  }),

  createSlot: authedQuery
    .input(z.object({
      startsAt: z.string(), endsAt: z.string(), jobPostingId: z.number().optional(),
      panelMemberIds: z.array(z.number()), capacity: z.number().min(1).max(5).default(1),
      locationText: z.string().trim().max(300).optional(),
      meetingUrl: z.string().trim().url().max(2000).optional().or(z.literal("")),
      notifyNow: z.boolean().default(true),
      notifyLater: z.boolean().default(true),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const startsAt = new Date(input.startsAt);
      const endsAt = new Date(input.endsAt);
      if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "The interview must end after it starts." });
      }
      if (!ALLOW_PAST_INTERVIEW_SLOTS && startsAt.getTime() <= Date.now()) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Choose a start time in the future. Candidates can only book interviews that haven't started yet." });
      }
      const existing = await db.from("interviewSlots").many<InterviewSlots>();
      const conflicts = panelConflicts({
        panelMemberIds: input.panelMemberIds, startsAt, endsAt, existing,
      });
      if (conflicts.length) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "A panel member is already assigned to an overlapping interview. Adjust the time or panel.",
        });
      }
      const meetingUrl = input.meetingUrl || null;
      const [row] = await db.from("interviewSlots").insert<InterviewSlots>({
        startsAt, endsAt,
        jobPostingId: input.jobPostingId ?? null, panelMemberIds: input.panelMemberIds as never,
        capacity: input.capacity,
        locationText: input.locationText || (meetingUrl ? "Video interview" : "In person — address to be confirmed"),
        teamsMeetingUrl: meetingUrl,
      });
      let laterSaved = true;
      if (!input.notifyLater) {
        try {
          await db.from("interviewSlots").eq("id", row.id).update({ notifyNewCandidates: false });
        } catch {
          laterSaved = false;
        }
      }
      await audit(sc.staff.fullName, "interview_slot_created", "interview_slots", row.id, {
        notifyNow: input.notifyNow, notifyLater: input.notifyLater,
      });
      const audience = await slotAudience(input.jobPostingId ?? null);
      let emailed = 0;
      if (input.notifyNow) {
        try {
          emailed = await emailCandidatesSlotsOpen(input.jobPostingId ?? null, appUrl(ctx.req));
        } catch (err) {
          console.error("[createSlot] email failed", err);
          waitUntil(emailCandidatesSlotsOpen(input.jobPostingId ?? null, appUrl(ctx.req)).catch(() => 0));
        }
      }
      return { id: row.id, readyNow: input.notifyNow ? audience.readyNow : 0, laterSaved, emailed };
    }),

  /** Offer 3+ date/time choices in one go (candidates pick one; double-booking is blocked). */
  createSlots: authedQuery
    .input(z.object({
      slots: z.array(z.object({ startsAt: z.string(), endsAt: z.string() })).min(MIN_OFFERED_SLOTS).max(20),
      jobPostingId: z.number().optional(),
      panelMemberIds: z.array(z.number()).min(1),
      capacity: z.number().min(1).max(5).default(1),
      locationText: z.string().trim().max(300).optional(),
      meetingUrl: z.string().trim().url().max(2000).optional().or(z.literal("")),
      notifyNow: z.boolean().default(true),
      notifyLater: z.boolean().default(true),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const parsed = input.slots.map((s, i) => {
        const startsAt = new Date(s.startsAt);
        const endsAt = new Date(s.endsAt);
        if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Slot ${i + 1}: the interview must end after it starts.` });
        }
        if (!ALLOW_PAST_INTERVIEW_SLOTS && startsAt.getTime() <= Date.now()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Slot ${i + 1}: choose a start time in the future.` });
        }
        return { startsAt, endsAt };
      });
      const overlaps = batchOverlaps(parsed);
      if (overlaps.length) {
        const [a, b] = overlaps[0]!;
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Slots ${a + 1} and ${b + 1} overlap. Give candidates distinct times so they can choose freely.`,
        });
      }
      const existing = await db.from("interviewSlots").many<InterviewSlots>();
      for (const [i, s] of parsed.entries()) {
        const conflicts = panelConflicts({
          panelMemberIds: input.panelMemberIds, startsAt: s.startsAt, endsAt: s.endsAt, existing,
        });
        if (conflicts.length) {
          throw new TRPCError({
            code: "CONFLICT",
            message: `Slot ${i + 1} clashes with an existing interview for a panel member. Pick another time.`,
          });
        }
      }
      const meetingUrl = input.meetingUrl || null;
      const locationText = input.locationText || (meetingUrl ? "Video interview" : "In person — address to be confirmed");
      const ids: number[] = [];
      for (const s of parsed) {
        const [row] = await db.from("interviewSlots").insert<InterviewSlots>({
          startsAt: s.startsAt, endsAt: s.endsAt,
          jobPostingId: input.jobPostingId ?? null, panelMemberIds: input.panelMemberIds as never,
          capacity: input.capacity, locationText, teamsMeetingUrl: meetingUrl,
        });
        ids.push(Number(row.id));
        if (!input.notifyLater) {
          try {
            await db.from("interviewSlots").eq("id", row.id).update({ notifyNewCandidates: false });
          } catch { /* column may be missing until 0003 */ }
        }
        existing.push(row);
      }
      await audit(sc.staff.fullName, "interview_slots_created", "interview_slots", ids[0]!, {
        count: ids.length, ids, notifyNow: input.notifyNow, notifyLater: input.notifyLater,
      });
      const audience = await slotAudience(input.jobPostingId ?? null);
      let emailed = 0;
      if (input.notifyNow) {
        try {
          emailed = await emailCandidatesSlotsOpen(input.jobPostingId ?? null, appUrl(ctx.req));
        } catch (err) {
          console.error("[createSlots] email failed", err);
          waitUntil(emailCandidatesSlotsOpen(input.jobPostingId ?? null, appUrl(ctx.req)).catch(() => 0));
        }
      }
      return {
        ids,
        count: ids.length,
        readyNow: input.notifyNow ? audience.readyNow : 0,
        laterSaved: input.notifyLater,
        emailed,
      };
    }),

  /**
   * Delete past interview slots explicitly selected by staff.
   * Cancels any leftover bookings first so candidate application rows stay intact.
   */
  deleteSlots: authedQuery
    .input(z.object({
      ids: z.array(z.number().int().positive()).min(1).max(50),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const uniqueIds = [...new Set(input.ids)];
      const slots = await db.from("interviewSlots").in("id", uniqueIds).many<InterviewSlots>();
      if (slots.length === 0) {
        throw new TRPCError({ code: "NOT_FOUND", message: "No matching interview slots found." });
      }
      const future = slots.filter((s) => slotStartsInFuture(s.startsAt));
      if (future.length) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only past slots can be deleted. Deselect any future times and try again.",
        });
      }
      const bookings = await db.from("interviewBookings").in("slotId", uniqueIds).many<InterviewBookings>();
      const activeBookings = bookings.filter((b) => b.status === "booked");
      if (bookings.length) {
        await db.from("interviewBookings").in("slotId", uniqueIds).delete();
      }
      await db.from("interviewSlots").in("id", uniqueIds).delete();
      await audit(sc.staff.fullName, "interview_slots_deleted", "interview_slots", undefined, {
        ids: uniqueIds,
        count: slots.length,
        cancelledBookings: activeBookings.length,
      });
      return {
        deleted: slots.length,
        cancelledBookings: activeBookings.length,
      };
    }),

  /** Offer a candidate 1+ private interview times; each becomes a capacity-1 slot only they can book. */
  proposeCandidateSlots: authedQuery
    .input(z.object({
      applicationId: z.number(),
      slots: z.array(z.object({ startsAt: z.string(), endsAt: z.string() })).min(1).max(20),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin", "team_leader", "interview_panel");
      const app = await db.from("applications").eq("id", input.applicationId).first<Applications>();
      if (!app) throw new TRPCError({ code: "NOT_FOUND", message: "Application not found" });
      const parsed = input.slots.map((s, i) => {
        const startsAt = new Date(s.startsAt);
        const endsAt = new Date(s.endsAt);
        if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Slot ${i + 1}: the interview must end after it starts.` });
        }
        if (!slotStartsInFuture(startsAt)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Slot ${i + 1}: choose a start time in the future.` });
        }
        return { startsAt, endsAt };
      });
      const ids: number[] = [];
      for (const s of parsed) {
        const [row] = await db.from("interviewSlots").insert<InterviewSlots>({
          applicationId: app.id,
          jobPostingId: app.jobPostingId,
          startsAt: s.startsAt,
          endsAt: s.endsAt,
          panelMemberIds: [] as never,
          capacity: 1,
          locationText: "Microsoft Teams (video interview)",
          teamsMeetingUrl: `https://teams.microsoft.com/l/meetup-join/${token().slice(0, 12)}`,
        });
        ids.push(Number(row.id));
      }
      await audit(sc.staff.fullName, "interview_slots_proposed", "applications", app.id, { count: ids.length });
      // Always email this candidate — propose-times previously created slots with no notification.
      let emailed = false;
      try {
        emailed = await emailProposedInterviewTimes(Number(app.id), appUrl(ctx.req), ids.length);
      } catch (err) {
        console.error("[proposeCandidateSlots] email failed", err);
      }
      await notifyRoles(["admin", "super_admin"], {
        type: "hr",
        title: "Interview times proposed",
        body: emailed
          ? `${ids.length} time(s) offered for application #${app.id} — candidate emailed.`
          : `${ids.length} time(s) offered for application #${app.id} — email could not be sent; check Email outbox.`,
        link: `/recruitment/pipeline/${app.id}`,
      });
      return { ids, emailed };
    }),

  /** Who a new slot would reach: candidates ready to book now, and those still on their pre-interview form. */
  slotAudience: authedQuery
    .input(z.object({ jobPostingId: z.number().optional() }))
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      return slotAudience(input.jobPostingId ?? null);
    }),

  submitScorecard: authedQuery
    .input(z.object({
      applicationId: z.number(),
      scores: z.array(z.object({ criterion: z.string(), score: z.number().min(1).max(5), comment: z.string().optional() })).min(1),
      recommendation: z.enum(["strong_yes", "yes", "no", "strong_no"]),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin", "interview_panel", "team_leader");
      const existing = await db.from("interviewScorecards").eq("applicationId", input.applicationId).eq("panelMemberId", sc.staff.id).first<InterviewScorecards>();
      if (existing) throw new TRPCError({ code: "CONFLICT", message: "You have already submitted your scorecard." });
      const total = input.scores.reduce((a, b) => a + b.score, 0);
      await db.from("interviewScorecards").insert({
        applicationId: input.applicationId, panelMemberId: sc.staff.id,
        scores: input.scores as never, total: String(total),
        recommendation: input.recommendation, submittedAt: new Date(),
      });
      const app = (await db.from("applications").eq("id", input.applicationId).first<Applications>())!;
      if (app.stage === "interview_booked") await pushStage(app.id, "interviewed", "System (panel scoring)");
      // automation: all panel submitted → notify admin
      const booking = await db.from("interviewBookings").eq("applicationId", app.id).eq("status", "booked").first<InterviewBookings>();
      if (booking) {
        const slot = await db.from("interviewSlots").eq("id", booking.slotId).first<InterviewSlots>();
        const panelCount = ((slot?.panelMemberIds as number[]) ?? []).length;
        const submitted = await db.from("interviewScorecards").eq("applicationId", app.id).count();
        if (panelCount > 0 && submitted >= panelCount) {
          await notifyRoles(["admin", "super_admin"], {
            type: "hr", title: "Candidate ready for decision",
            body: `All panel scorecards submitted for application #${app.id}.`,
            link: `/recruitment/pipeline/${app.id}`,
          });
        }
      }
      await audit(sc.staff.fullName, "scorecard_submitted", "applications", input.applicationId, { total });
      return { ok: true, total };
    }),

  leaderboard: authedQuery
    .input(z.object({ jobId: z.number().optional() }))
    .query(async ({ ctx, input }) => {
      requireRole(await getStaff(ctx), ...RECRUITMENT_ROLES);
      const appsQuery = db.from("applications");
      if (input.jobId) appsQuery.eq("jobPostingId", input.jobId);
      const apps = await appsQuery.many<Applications>();
      const cards = await db.from("interviewScorecards").many<InterviewScorecards>();
      const cands = await db.from("candidates").many<Candidates>();
      const interviewed = apps.filter((a) => ["interviewed", "approved", "compliance_docs_requested", "compliance_docs_complete", "offer_sent", "offer_accepted", "training_booked", "online_training_in_progress", "dbs_verified", "training_complete", "hired"].includes(a.stage));
      return interviewed.map((a) => {
        const mine = cards.filter((c) => c.applicationId === a.id);
        const avg = mine.length ? mine.reduce((x, c) => x + Number(c.total ?? 0), 0) / mine.length : 0;
        const panelPct = mine.length ? Math.round((avg / 30) * 100) : 0;
        const combined = Math.round(0.5 * (a.aiScore ?? 0) + 0.5 * panelPct);
        return {
          applicationId: a.id, stage: a.stage, aiScore: a.aiScore,
          panelAvg: mine.length ? Number(avg.toFixed(1)) : null, panelPct, combined,
          candidate: cands.find((c) => c.id === a.candidateId),
          scorecards: mine.length,
        };
      }).sort((a, b) => b.combined - a.combined);
    }),

  // ── Compliance ──
  requestComplianceDocs: authedQuery
    .input(z.object({ applicationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      await requestComplianceForApplication({
        applicationId: input.applicationId,
        actorName: sc.staff.fullName,
        baseUrl: appUrl(ctx.req),
      });
      return { ok: true };
    }),

  /** Prepare a draft offer after compliance/refs are verified (no email). */
  prepareOfferDraft: authedQuery
    .input(z.object({ applicationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const result = await prepareOfferDraftIfReady({ applicationId: input.applicationId });
      if (!result.ready) {
        throw new TRPCError({ code: "BAD_REQUEST", message: result.reason ?? "Could not prepare offer draft" });
      }
      await audit(sc.staff.fullName, "offer_draft_prepared", "applications", input.applicationId);
      return { ok: true, offerId: result.offerId };
    }),

  /** Edit draft offer letter content before approval/send. */
  updateOfferContent: authedQuery
    .input(z.object({
      applicationId: z.number(),
      content: z.string().trim().min(40).max(20_000),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const offer = await db.from("offerLetters").eq("applicationId", input.applicationId).order("id", "desc").first<OfferLetters>();
      if (!offer) throw new TRPCError({ code: "NOT_FOUND", message: "No offer letter draft found." });
      if (offer.sentAt && offer.acceptedAt) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This offer has already been accepted and cannot be edited." });
      }
      const patch: Record<string, unknown> = {
        content: input.content,
        // Editing after approval returns it to draft so they must re-approve.
        templateVersion: offer.sentAt ? offer.templateVersion : OFFER_DRAFT,
      };
      if (!offer.sentAt) patch.sentAt = null;
      try {
        await db.from("offerLetters").eq("id", offer.id).update({
          ...patch,
          pdfFileKey: null,
          pdfFileName: null,
        });
      } catch {
        await db.from("offerLetters").eq("id", offer.id).update(patch);
      }
      await audit(sc.staff.fullName, "offer_content_updated", "offer_letters", offer.id, { applicationId: input.applicationId });
      return { ok: true };
    }),

  /** Approve a draft offer so it can be sent. */
  approveOfferLetter: authedQuery
    .input(z.object({ applicationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const offer = await db.from("offerLetters").eq("applicationId", input.applicationId).order("id", "desc").first<OfferLetters>();
      if (!offer) throw new TRPCError({ code: "NOT_FOUND", message: "No offer letter draft found. Prepare the draft first." });
      if (offer.sentAt) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This offer has already been sent." });
      }
      if (!offer.content?.trim()) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Offer content is empty — edit it before approving." });
      }
      await db.from("offerLetters").eq("id", offer.id).update({ templateVersion: OFFER_APPROVED });
      await audit(sc.staff.fullName, "offer_approved", "offer_letters", offer.id, { applicationId: input.applicationId });
      return { ok: true };
    }),

  /** Manual send / resend offer letter (requires approval for first send). */
  sendOfferLetter: authedQuery
    .input(z.object({ applicationId: z.number(), forceResend: z.boolean().default(false) }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const result = await sendOfferLetterManual({
        applicationId: input.applicationId,
        baseUrl: appUrl(ctx.req),
        actor: sc.staff.fullName,
        forceResend: input.forceResend,
      });
      if (!result.sent) {
        throw new TRPCError({ code: "BAD_REQUEST", message: result.reason ?? "Could not send offer letter" });
      }
      await audit(sc.staff.fullName, input.forceResend ? "offer_resent" : "offer_sent_manual", "applications", input.applicationId);
      return { ok: true };
    }),

  /** Send the main employment contract (after refs/compliance complete). */
  sendEmploymentContract: authedQuery
    .input(z.object({ applicationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const result = await sendEmploymentContract({
        applicationId: input.applicationId,
        baseUrl: appUrl(ctx.req),
        actor: sc.staff.fullName,
      });
      if (!result.sent) {
        throw new TRPCError({ code: "BAD_REQUEST", message: result.reason ?? "Could not send employment contract" });
      }
      await audit(sc.staff.fullName, "employment_contract_sent", "applications", input.applicationId);
      return { ok: true };
    }),

  // ── Offer Documents library ──
  offerDocuments: authedQuery
    .input(z.object({
      q: z.string().optional(),
      docType: z.enum(["offer_letter", "employment_contract"]).optional(),
      jobPostingId: z.number().optional(),
      status: z.enum(["active", "inactive", "archived"]).optional(),
    }).optional())
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      return listOfferDocuments(input ?? {});
    }),

  offerDocumentUploadUrl: authedQuery
    .input(z.object({ fileName: z.string().min(1).max(255) }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      if (!/\.(pdf|docx?)$/i.test(input.fileName)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Upload a PDF or Word document (.pdf, .docx)." });
      }
      return documentUploadTarget("offer-library", input.fileName);
    }),

  createOfferDocument: authedQuery
    .input(z.object({
      name: z.string().trim().min(2).max(200),
      docType: z.enum(["offer_letter", "employment_contract"]),
      fileKey: z.string().min(1),
      fileName: z.string().min(1).max(255),
      notes: z.string().trim().max(2000).optional(),
      allRoles: z.boolean().default(false),
      jobPostingIds: z.array(z.number()).default([]),
      status: z.enum(["active", "inactive"]).default("active"),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      if (!input.allRoles && input.jobPostingIds.length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Link at least one role, or mark as All roles." });
      }
      const inspected = await inspectDocument(input.fileKey);
      if (!inspected) throw new TRPCError({ code: "BAD_REQUEST", message: "Upload the file before saving." });
      if (inspected.size > MAX_OFFER_DOC_BYTES) {
        await removeDocument(input.fileKey).catch(() => {});
        throw new TRPCError({ code: "BAD_REQUEST", message: "File must be 15 MB or smaller." });
      }
      const mime = sniffOfferUpload(inspected.head, input.fileName);
      if (!mime) {
        await removeDocument(input.fileKey).catch(() => {});
        throw new TRPCError({ code: "BAD_REQUEST", message: "Only PDF and Word (.pdf, .docx) files are accepted." });
      }
      const [row] = await db.from("offerDocuments").insert<OfferDocuments>({
        name: input.name,
        docType: input.docType,
        fileKey: input.fileKey,
        fileName: input.fileName,
        contentType: mime,
        fileSize: inspected.size,
        notes: input.notes || null,
        allRoles: input.allRoles,
        status: input.status,
        createdBy: sc.staff.fullName,
      });
      await setDocumentRoles(Number(row.id), input.jobPostingIds, input.allRoles);
      await audit(sc.staff.fullName, "offer_document_uploaded", "offer_documents", row.id, { name: input.name, docType: input.docType });
      return { id: Number(row.id) };
    }),

  updateOfferDocument: authedQuery
    .input(z.object({
      id: z.number(),
      name: z.string().trim().min(2).max(200).optional(),
      notes: z.string().trim().max(2000).nullable().optional(),
      allRoles: z.boolean().optional(),
      jobPostingIds: z.array(z.number()).optional(),
      status: z.enum(["active", "inactive", "archived"]).optional(),
      fileKey: z.string().optional(),
      fileName: z.string().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const existing = await db.from("offerDocuments").eq("id", input.id).first<OfferDocuments>();
      if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
      const patch: Record<string, unknown> = { updatedAt: new Date() };
      if (input.name != null) patch.name = input.name;
      if (input.notes !== undefined) patch.notes = input.notes;
      if (input.status != null) patch.status = input.status;
      if (input.allRoles != null) patch.allRoles = input.allRoles;
      if (input.fileKey && input.fileName) {
        const inspected = await inspectDocument(input.fileKey);
        if (!inspected) throw new TRPCError({ code: "BAD_REQUEST", message: "Upload the replacement file first." });
        if (inspected.size > MAX_OFFER_DOC_BYTES) {
          await removeDocument(input.fileKey).catch(() => {});
          throw new TRPCError({ code: "BAD_REQUEST", message: "File must be 15 MB or smaller." });
        }
        const mime = sniffOfferUpload(inspected.head, input.fileName);
        if (!mime) {
          await removeDocument(input.fileKey).catch(() => {});
          throw new TRPCError({ code: "BAD_REQUEST", message: "Only PDF and Word (.pdf, .docx) files are accepted." });
        }
        patch.fileKey = input.fileKey;
        patch.fileName = input.fileName;
        patch.contentType = mime;
        patch.fileSize = inspected.size;
      }
      await db.from("offerDocuments").eq("id", input.id).update(patch);
      if (input.allRoles != null || input.jobPostingIds) {
        await setDocumentRoles(
          input.id,
          input.jobPostingIds ?? [],
          input.allRoles ?? existing.allRoles,
        );
      }
      await audit(sc.staff.fullName, "offer_document_updated", "offer_documents", input.id);
      return { ok: true };
    }),

  offerDocumentUrl: authedQuery
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const doc = await db.from("offerDocuments").eq("id", input.id).first<OfferDocuments>();
      if (!doc?.fileKey) throw new TRPCError({ code: "NOT_FOUND" });
      return { url: await documentDownloadUrl(doc.fileKey), fileName: doc.fileName, contentType: doc.contentType };
    }),

  libraryDocsForSend: authedQuery
    .input(z.object({
      applicationId: z.number(),
      docType: z.enum(["offer_letter", "employment_contract"]),
    }))
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const app = await db.from("applications").eq("id", input.applicationId).first<Applications>();
      if (!app) throw new TRPCError({ code: "NOT_FOUND" });
      return activeDocsForJob(input.docType, Number(app.jobPostingId));
    }),

  sendLibraryDocument: authedQuery
    .input(z.object({
      applicationId: z.number(),
      documentId: z.number(),
      message: z.string().trim().max(1000).optional(),
      forceResend: z.boolean().default(false),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const result = await sendLibraryDocument({
        applicationId: input.applicationId,
        documentId: input.documentId,
        message: input.message,
        actor: sc.staff.fullName,
        baseUrl: appUrl(ctx.req),
        forceResend: input.forceResend,
      });
      return { ok: true, sendId: result.sendId };
    }),

  withdrawLibrarySend: authedQuery
    .input(z.object({ sendId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      await withdrawLibrarySend({ sendId: input.sendId, actor: sc.staff.fullName });
      return { ok: true };
    }),

  librarySendUrl: authedQuery
    .input(z.object({ sendId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, ...RECRUITMENT_ROLES);
      const send = await db.from("candidateOfferSends").eq("id", input.sendId).first<CandidateOfferSends>();
      if (!send) throw new TRPCError({ code: "NOT_FOUND" });
      return { url: await documentDownloadUrl(send.snapshotFileKey), fileName: send.snapshotFileName };
    }),

  verifyDocument: authedQuery
    .input(z.object({ id: z.number(), expiresAt: z.string().optional() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const pendingDoc = await db.from("complianceDocuments").eq("id", input.id).first<ComplianceDocuments>();
      if (!pendingDoc) throw new TRPCError({ code: "NOT_FOUND" });
      if (pendingDoc.status !== "uploaded" && pendingDoc.status !== "verified") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Only uploaded documents can be verified." });
      }
      let expiresAt = input.expiresAt || null;
      // One-off hire docs / non-tracked keys must never carry an expiry.
      if (!complianceKeyTracksExpiry(pendingDoc.requirementKey) || isNonExpiringComplianceKey(pendingDoc.requirementKey)) {
        expiresAt = null;
      } else if (!expiresAt) {
        // Only auto-fill when the catalog says this key renews on a schedule (e.g. DBS).
        // Photo ID / licence: HR enters the date from the document — never invent one.
        const req = await db.from("complianceRequirements").eq("key", pendingDoc.requirementKey).first<ComplianceRequirements>();
        if (req?.expiresAfterMonths && pendingDoc.requirementKey === "dbs_enhanced") {
          const d = new Date();
          d.setMonth(d.getMonth() + req.expiresAfterMonths);
          expiresAt = d.toISOString().slice(0, 10);
        }
      }
      await db.from("complianceDocuments").eq("id", input.id).update({
        status: "verified", verifiedBy: sc.staff.fullName, verifiedAt: new Date(), expiresAt,
      });
      await audit(sc.staff.fullName, "document_verified", "compliance_documents", input.id);
      // When the last required doc (incl. references) is verified → draft offer for review (no email).
      await maybePrepareOfferAfterDocVerify({ documentId: input.id });
      return { ok: true };
    }),

  /** Short-lived link to an uploaded compliance document (office staff, or own staff record). */
  documentUrl: authedQuery
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      const doc = await db.from("complianceDocuments").eq("id", input.id).first<ComplianceDocuments>();
      if (!doc?.fileKey) throw new TRPCError({ code: "NOT_FOUND", message: "No file has been uploaded for this document." });
      const isOwnStaffDoc = doc.ownerType === "staff" && Number(doc.ownerId) === Number(sc.staff.id);
      if (!isOwnStaffDoc) {
        requireRole(sc, "super_admin", "admin", "care_coordinator", "team_leader", "supervisor");
      }
      await audit(sc.staff.fullName, "document_viewed", "compliance_documents", input.id);
      return { url: await documentDownloadUrl(doc.fileKey) };
    }),

  rejectDocument: authedQuery
    .input(z.object({ id: z.number(), reason: z.string().min(3) }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      await db.from("complianceDocuments").eq("id", input.id).update({
        status: "rejected", rejectionReason: input.reason,
      });
      await audit(sc.staff.fullName, "document_rejected", "compliance_documents", input.id, { reason: input.reason });
      const doc = await db.from("complianceDocuments").eq("id", input.id).first<ComplianceDocuments>();
      if (doc?.ownerType === "candidate") {
        const app = await complianceApplication(Number(doc.ownerId));
        const req = await db.from("complianceRequirements").eq("key", doc.requirementKey).first<ComplianceRequirements>();
        const what = req
          ? resolveComplianceRequirement(req).label
          : doc.requirementKey.replace(/_/g, " ");
        if (app) await emailCandidate(Number(app.id), "document_rejected", appUrl(ctx.req), { note: `${what}. ${input.reason}` });
      }
      return { ok: true };
    }),

  complianceQueue: authedQuery.query(async ({ ctx }) => {
    requireRole(await getStaff(ctx), "super_admin", "admin", "team_leader");
    const docs = await db.from("complianceDocuments").in("status", ["requested", "uploaded", "rejected"]).order("createdAt", "desc").many<ComplianceDocuments>();
    const reqs = await db.from("complianceRequirements").many<ComplianceRequirements>();
    const cands = await db.from("candidates").many<Candidates>();
    const staff = await db.from("staffProfiles").many<StaffProfiles>();
    return docs
      .filter((d) => !isRemovedComplianceKey(d.requirementKey))
      .map((d) => {
        const raw = reqs.find((r) => r.key === d.requirementKey);
        const resolved = raw
          ? resolveComplianceRequirement(raw)
          : resolveComplianceRequirement({ key: d.requirementKey, label: d.requirementKey.replace(/_/g, " ") });
        return {
          ...d,
          requirement: raw
            ? { ...raw, ...resolved, required: raw.required, tracksExpiry: complianceKeyTracksExpiry(d.requirementKey) }
            : { ...resolved, required: true, tracksExpiry: complianceKeyTracksExpiry(d.requirementKey) },
          ownerName: d.ownerType === "candidate"
            ? (() => { const c = cands.find((x) => x.id === d.ownerId); return c ? `${c.firstName} ${c.lastName}` : `#${d.ownerId}`; })()
            : staff.find((x) => x.id === d.ownerId)?.fullName ?? `#${d.ownerId}`,
        };
      });
  }),

  complianceMatrix: authedQuery.query(async ({ ctx }) => {
    requireRole(await getStaff(ctx), ...COMPLIANCE_MATRIX_ROLES);
    const staff = await db.from("staffProfiles").isNull("deletedAt").many<StaffProfiles>();
    const docs = await db.from("complianceDocuments").eq("ownerType", "staff").many<ComplianceDocuments>();
    const reqs = await db.from("complianceRequirements").many<ComplianceRequirements>();
    const enrolments = await db.from("trainingEnrolments").eq("personType", "staff").many<TrainingEnrolments>();
    const courses = await db.from("trainingCourses").many<TrainingCourses>();
    const today = new Date().toISOString().slice(0, 10);
    const in30 = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
    const cell = (status?: string, exp?: string | null) => {
      if (!status || status !== "verified" && status !== "completed") return "red";
      if (exp && exp < today) return "red";
      if (exp && exp < in30) return "amber";
      return "green";
    };
    const keyReqs = reqs.filter((r) =>
      ["dbs_enhanced", "right_to_work", "photo_id", "driving_docs"].includes(r.key));
    const keyCourses = courses.filter((c) => c.mandatory).slice(0, 6);
    return {
      requirements: keyReqs, courses: keyCourses,
      rows: staff.map((s2) => ({
        staff: s2,
        docs: keyReqs.map((r) => {
          const d = docs
            .filter((x) => x.ownerId === s2.id && x.requirementKey === r.key && x.status !== "superseded" && x.status !== "cancelled")
            .sort((a, b) => Number(b.id) - Number(a.id))[0];
          return { key: r.key, status: d?.status ?? "missing", expiresAt: d?.expiresAt ?? null, rag: cell(d?.status, d?.expiresAt ?? null) };
        }),
        training: keyCourses.map((c) => {
          const e = enrolments.filter((x) => x.personId === s2.id && x.courseId === c.id)[0];
          return { courseId: c.id, status: e?.status ?? "missing", expiresAt: e?.expiresAt ?? null, rag: cell(e?.status, e?.expiresAt ?? null) };
        }),
      })),
    };
  }),

  /** Traffic-light expiry board — staff docs, training, care/support plan reviews. */
  expiryDashboard: authedQuery
    .input(z.object({
      staffId: z.number().optional(),
      documentType: z.string().optional(),
      rag: z.enum(["green", "amber", "red"]).optional(),
      maxDaysToExpiry: z.number().int().min(-3650).max(3650).optional(),
      includePlans: z.boolean().optional(),
    }).optional())
    .query(async ({ ctx, input }) => {
      requireRole(await getStaff(ctx), ...COMPLIANCE_MATRIX_ROLES);
      return buildExpiryDashboard(input ?? {});
    }),

  /** Manual / Settings trigger for the daily expiry reminder job. */
  runExpiryReminders: authedQuery
    .mutation(async ({ ctx }) => {
      requireRole(await getStaff(ctx), "super_admin", "admin");
      return runExpiryReminderJob();
    }),

  /** Step 1: signed upload URL for a staff document renewal. */
  renewUploadUrl: authedQuery
    .input(z.object({
      staffId: z.number(),
      requirementKey: z.string().min(1).max(60),
      fileName: z.string().min(1).max(255),
      size: z.number().int().positive(),
    }))
    .mutation(async ({ ctx, input }) => {
      requireRole(await getStaff(ctx), ...COMPLIANCE_MATRIX_ROLES);
      if (input.size > 10 * 1024 * 1024) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Files must be 10 MB or smaller." });
      }
      const staff = await db.from("staffProfiles").eq("id", input.staffId).first<StaffProfiles>();
      if (!staff) throw new TRPCError({ code: "NOT_FOUND", message: "Staff member not found." });
      try {
        return await documentUploadTarget(`staff-${input.staffId}`, input.fileName);
      } catch (err) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: err instanceof Error ? err.message : "Upload failed.",
        });
      }
    }),

  /**
   * Extend the expiry / due date on a tracker row without uploading a new file.
   * Registered Managers (super_admin / admin) only.
   */
  extendDocumentExpiry: authedQuery
    .input(z.object({
      subjectType: z.enum(["compliance", "training", "plan_review"]),
      subjectId: z.number().int().positive(),
      expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      reason: z.string().trim().max(500).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const today = new Date().toISOString().slice(0, 10);
      if (input.expiresAt < today) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choose a new expiry date that is today or in the future.",
        });
      }

      if (input.subjectType === "compliance") {
        const doc = await db.from("complianceDocuments").eq("id", input.subjectId).first<ComplianceDocuments>();
        if (!doc || doc.ownerType !== "staff") {
          throw new TRPCError({ code: "NOT_FOUND", message: "Document not found." });
        }
        if (doc.status === "superseded" || doc.status === "cancelled") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "This document is no longer active." });
        }
        if (isNonExpiringComplianceKey(doc.requirementKey)) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "This document type does not expire." });
        }
        if (doc.expiresAt && input.expiresAt < doc.expiresAt.slice(0, 10)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "The new date must be on or after the current expiry date. Use Renew if you are replacing the document.",
          });
        }
        await db.from("complianceDocuments").eq("id", doc.id).update({
          expiresAt: input.expiresAt,
          ...(doc.status !== "verified"
            ? { status: "verified", verifiedBy: sc.staff.fullName, verifiedAt: new Date() }
            : {}),
        });
        await clearReminderState("compliance", Number(doc.id));
        await audit(sc.staff.fullName, "document_expiry_extended", "compliance_documents", doc.id, {
          previousExpiresAt: doc.expiresAt,
          expiresAt: input.expiresAt,
          reason: input.reason ?? null,
          staffId: Number(doc.ownerId),
          requirementKey: doc.requirementKey,
        });
        await notify({
          staffId: Number(doc.ownerId),
          type: "expiry_alert",
          title: "Document expiry extended",
          body: `Your ${doc.requirementKey.replaceAll("_", " ")} expiry is now ${input.expiresAt}.`,
          link: `/staff/${doc.ownerId}`,
        });
        return { ok: true };
      }

      if (input.subjectType === "training") {
        const enrolment = await db.from("trainingEnrolments").eq("id", input.subjectId).first<TrainingEnrolments>();
        if (!enrolment || enrolment.personType !== "staff") {
          throw new TRPCError({ code: "NOT_FOUND", message: "Training record not found." });
        }
        if (enrolment.expiresAt && input.expiresAt < enrolment.expiresAt.slice(0, 10)) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "The new date must be on or after the current expiry date.",
          });
        }
        await db.from("trainingEnrolments").eq("id", enrolment.id).update({ expiresAt: input.expiresAt });
        await clearReminderState("training", Number(enrolment.id));
        await audit(sc.staff.fullName, "training_expiry_extended", "training_enrolments", enrolment.id, {
          previousExpiresAt: enrolment.expiresAt,
          expiresAt: input.expiresAt,
          reason: input.reason ?? null,
          staffId: Number(enrolment.personId),
        });
        return { ok: true };
      }

      const review = await db.from("planReviews").eq("id", input.subjectId).first<PlanReviews>();
      if (!review) throw new TRPCError({ code: "NOT_FOUND", message: "Plan review not found." });
      if (["completed", "cancelled"].includes(review.status)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This plan review is already closed." });
      }
      if (input.expiresAt < review.dueDate.slice(0, 10)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The new due date must be on or after the current due date.",
        });
      }
      await db.from("planReviews").eq("id", review.id).update({
        dueDate: input.expiresAt,
        status: review.status === "overdue" ? "scheduled" : review.status,
      });
      await clearReminderState("plan_review", Number(review.id));
      await audit(sc.staff.fullName, "plan_review_due_extended", "plan_reviews", review.id, {
        previousDueDate: review.dueDate,
        dueDate: input.expiresAt,
        reason: input.reason ?? null,
      });
      return { ok: true };
    }),

  /**
   * Step 2: record renewed file (or text) with a new expiry.
   * Supersedes the previous verified document and clears reminder state.
   */
  renewDocument: authedQuery
    .input(z.object({
      staffId: z.number(),
      requirementKey: z.string().min(1).max(60),
      expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      fileName: z.string().min(1).max(255).optional(),
      key: z.string().min(1).max(400).optional(),
      textValue: z.string().trim().min(1).max(4000).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, ...COMPLIANCE_MATRIX_ROLES);
      const staff = await db.from("staffProfiles").eq("id", input.staffId).first<StaffProfiles>();
      if (!staff) throw new TRPCError({ code: "NOT_FOUND", message: "Staff member not found." });
      const req = await db.from("complianceRequirements").eq("key", input.requirementKey).first<ComplianceRequirements>();
      const resolved = req
        ? resolveComplianceRequirement(req)
        : resolveComplianceRequirement({ key: input.requirementKey, label: input.requirementKey });

      let fileKey: string | null = null;
      let fileName: string | null = null;
      let textValue: string | null = null;

      if (resolved.inputKind === "text") {
        if (!input.textValue?.trim()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Enter the renewed text value (e.g. share code)." });
        }
        textValue = input.textValue.trim();
        fileName = textValue.length > 80 ? `${textValue.slice(0, 77)}…` : textValue;
      } else {
        if (!input.key || !input.fileName) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Upload the renewed document file first." });
        }
        if (!input.key.startsWith(`staff-${input.staffId}/`) || input.key.includes("..")) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "That upload does not belong to this staff member." });
        }
        const stored = await inspectDocument(input.key);
        if (!stored) throw new TRPCError({ code: "BAD_REQUEST", message: "The file did not reach storage. Try again." });
        if (stored.size > 10 * 1024 * 1024) {
          await removeDocument(input.key);
          throw new TRPCError({ code: "BAD_REQUEST", message: "Files must be 10 MB or smaller." });
        }
        if (!sniffDocument(stored.head, input.fileName)) {
          await removeDocument(input.key);
          throw new TRPCError({ code: "BAD_REQUEST", message: "Upload a PDF, photo (JPG, PNG, HEIC) or Word document." });
        }
        fileKey = input.key;
        fileName = input.fileName;
      }

      const previous = await db.from("complianceDocuments")
        .eq("ownerType", "staff")
        .eq("ownerId", input.staffId)
        .eq("requirementKey", input.requirementKey)
        .many<ComplianceDocuments>();
      for (const old of previous) {
        if (["verified", "uploaded", "requested"].includes(old.status)) {
          await db.from("complianceDocuments").eq("id", old.id).update({ status: "superseded" });
          await clearReminderState("compliance", Number(old.id));
        }
      }

      if (isNonExpiringComplianceKey(input.requirementKey)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "This document type does not expire and cannot be renewed with an expiry date.",
        });
      }

      const [row] = await db.from("complianceDocuments").insert<ComplianceDocuments>({
        ownerType: "staff",
        ownerId: input.staffId,
        requirementKey: input.requirementKey,
        fileName,
        fileKey,
        textValue,
        status: "verified",
        verifiedBy: sc.staff.fullName,
        verifiedAt: new Date(),
        expiresAt: input.expiresAt,
      });

      await audit(sc.staff.fullName, "document_renewed", "compliance_documents", row.id, {
        staffId: input.staffId,
        requirementKey: input.requirementKey,
        expiresAt: input.expiresAt,
        superseded: previous.map((p) => Number(p.id)),
      });
      await notify({
        staffId: input.staffId,
        type: "expiry_alert",
        title: `${resolved.label} renewed`,
        body: `Your ${resolved.label} is now on file until ${input.expiresAt}.`,
        link: `/staff/${input.staffId}`,
      });
      return { id: Number(row.id) };
    }),

  // ── Training ──
  courses: authedQuery.query(async () => db.from("trainingCourses").order("title", "asc").many<TrainingCourses>()),

  createCourse: authedQuery
    .input(z.object({
      title: z.string().trim().min(2).max(200),
      type: z.enum(["online", "in_person"]),
      provider: z.string().trim().max(120).optional(),
      durationHours: z.number().positive().max(80).optional(),
      courseUrl: z.string().trim().url().max(2000).optional().or(z.literal("")),
      mandatory: z.boolean().default(true),
      renewEveryMonths: z.number().int().min(1).max(120).optional().nullable(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const courseUrl = input.courseUrl?.trim() || null;
      if (input.type === "online" && !courseUrl) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Add the course URL so candidates know where to take the online training.",
        });
      }
      const [row] = await db.from("trainingCourses").insert<TrainingCourses>({
        title: input.title,
        type: input.type === "in_person" ? "classroom" : "online",
        provider: input.provider || "Unique Care Academy",
        durationHours: input.durationHours != null ? String(input.durationHours) : null,
        mandatory: input.mandatory,
        renewEveryMonths: input.renewEveryMonths ?? null,
      });
      let urlSaved = true;
      if (courseUrl) {
        try {
          await db.from("trainingCourses").eq("id", row.id).update({ courseUrl });
        } catch {
          urlSaved = false;
        }
      }
      await audit(sc.staff.fullName, "training_course_created", "training_courses", row.id, {
        type: input.type, courseUrl: !!courseUrl,
      });
      return { id: Number(row.id), urlSaved };
    }),

  updateCourse: authedQuery
    .input(z.object({
      id: z.number(),
      title: z.string().trim().min(2).max(200),
      type: z.enum(["online", "in_person"]),
      provider: z.string().trim().max(120).optional().nullable(),
      durationHours: z.number().positive().max(80).optional().nullable(),
      courseUrl: z.string().trim().url().max(2000).optional().or(z.literal("")).nullable(),
      mandatory: z.boolean(),
      renewEveryMonths: z.number().int().min(1).max(120).optional().nullable(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const existing = await db.from("trainingCourses").eq("id", input.id).first<TrainingCourses>();
      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Course not found." });
      const courseUrl = input.courseUrl == null ? null : (input.courseUrl.trim() || null);
      if (input.type === "online" && !courseUrl) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Online courses need a URL candidates can open to take the training.",
        });
      }
      await db.from("trainingCourses").eq("id", input.id).update({
        title: input.title,
        type: input.type === "in_person" ? "classroom" : "online",
        provider: input.provider ?? existing.provider,
        durationHours: input.durationHours != null ? String(input.durationHours) : null,
        mandatory: input.mandatory,
        renewEveryMonths: input.renewEveryMonths ?? null,
      });
      let urlSaved = true;
      if (input.courseUrl !== undefined) {
        try {
          await db.from("trainingCourses").eq("id", input.id).update({ courseUrl });
        } catch {
          urlSaved = false;
        }
      }
      await audit(sc.staff.fullName, "training_course_updated", "training_courses", input.id, { type: input.type });
      return { ok: true, urlSaved };
    }),

  createSession: authedQuery
    .input(z.object({
      courseId: z.number(),
      startsAt: z.string(), endsAt: z.string(),
      delivery: z.enum(["in_person", "online"]).default("in_person"),
      location: z.string().trim().max(200).optional(),
      meetingUrl: z.string().trim().url().max(500).optional(),
      capacity: z.number().int().min(1).max(100).optional(),
      trainerStaffId: z.number().optional(),
      trainerName: z.string().trim().max(120).optional(),
      trainerEmail: z.string().trim().email().optional(),
      notes: z.string().trim().max(1000).optional(),
      notifyCandidates: z.boolean().default(true),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const course = await db.from("trainingCourses").eq("id", input.courseId).first<TrainingCourses>();
      if (!course) throw new TRPCError({ code: "NOT_FOUND", message: "Course not found" });
      const starts = new Date(input.startsAt);
      const ends = new Date(input.endsAt);
      if (Number.isNaN(starts.getTime()) || Number.isNaN(ends.getTime()) || ends <= starts) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "The session must end after it starts." });
      }
      if (starts.getTime() < Date.now()) throw new TRPCError({ code: "BAD_REQUEST", message: "Pick a date and time in the future." });
      let trainerName = input.trainerName || null;
      let trainerEmail = input.trainerEmail || null;
      if (input.trainerStaffId) {
        const t = await db.from("staffProfiles").eq("id", input.trainerStaffId).first<StaffProfiles>();
        if (!t) throw new TRPCError({ code: "NOT_FOUND", message: "That trainer is not on the staff list." });
        trainerName = t.fullName;
        trainerEmail = t.email ?? trainerEmail;
      }
      const [row] = await db.from("trainingSessions").insert<TrainingSessions>({
        courseId: input.courseId, startsAt: starts, endsAt: ends,
        location: input.delivery === "online" ? "Online" : input.location || null,
        capacity: input.capacity ?? 12, trainerName,
      });
      const extras = {
        delivery: input.delivery, meetingUrl: input.delivery === "online" ? input.meetingUrl ?? null : null,
        trainerStaffId: input.trainerStaffId ?? null, trainerEmail, notes: input.notes || null,
        registerToken: newRegisterToken(),
      };
      let session: TrainingSessions = row;
      let extrasSaved = true;
      try {
        await db.from("trainingSessions").eq("id", row.id).update(extras);
        session = { ...row, ...extras };
      } catch {
        extrasSaved = false;
      }
      await audit(sc.staff.fullName, "training_session_created", "training_sessions", row.id, {
        course: course.title, delivery: input.delivery, trainer: trainerName, notifyCandidates: input.notifyCandidates,
      });
      const baseUrl = appUrl(ctx.req);
      const waiting = input.notifyCandidates ? (await inductionAudience()).length : 0;
      const trainerEmailed = extrasSaved && !!trainerEmail;
      waitUntil((async () => {
        if (trainerEmailed) await emailTrainer(session, course, baseUrl).catch(() => {});
        if (input.notifyCandidates) await emailInductionOpen(session, baseUrl).catch(() => {});
      })());
      return { ok: true, id: row.id, extrasSaved, trainerEmailed, emailingCandidates: waiting };
    }),

  sessions: authedQuery.query(async ({ ctx }) => {
    requireRole(await getStaff(ctx), "super_admin", "admin", "team_leader");
    const sessions = await db.from("trainingSessions").order("startsAt", "asc").many<TrainingSessions>();
    const courses = await db.from("trainingCourses").many<TrainingCourses>();
    const attendees = await sessionAttendees(sessions);
    const baseUrl = appUrl(ctx.req);
    return sessions.map((se) => ({
      ...se,
      registerToken: undefined,
      registerUrl: se.registerToken ? registerUrl(baseUrl, se.registerToken) : null,
      course: courses.find((c) => c.id === se.courseId),
      attendees: attendees.get(Number(se.id)) ?? [],
    }));
  }),

  /** People who can run a session: staff with an email address, plus outside trainers used before. */
  trainerOptions: authedQuery.query(async ({ ctx }) => {
    requireRole(await getStaff(ctx), "super_admin", "admin");
    const staff = await db.from("staffProfiles").eq("status", "active").order("fullName", "asc").many<StaffProfiles>();
    const sessions = await db.from("trainingSessions").order("id", "desc").many<TrainingSessions>();
    const external = new Map<string, { name: string; email: string }>();
    for (const s of sessions) {
      if (s.trainerStaffId || !s.trainerName || !s.trainerEmail) continue;
      const key = s.trainerEmail.toLowerCase();
      if (!external.has(key)) external.set(key, { name: s.trainerName, email: s.trainerEmail });
    }
    const locations = [...new Set(sessions.filter((s) => s.delivery !== "online" && s.location).map((s) => s.location!))].slice(0, 8);
    return {
      staff: staff.filter((s) => s.email).map((s) => ({ id: Number(s.id), name: s.fullName, email: s.email!, jobTitle: s.jobTitle })),
      external: [...external.values()],
      locations,
      waitingForInduction: (await inductionAudience()).length,
    };
  }),

  markAttendance: authedQuery
    .input(z.object({ enrolmentId: z.number(), mark: z.enum(["present", "absent", "booked"]) }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin", "team_leader");
      const e = await db.from("trainingEnrolments").eq("id", input.enrolmentId).first<TrainingEnrolments>();
      if (!e?.sessionId) throw new TRPCError({ code: "NOT_FOUND", message: "That booking no longer exists." });
      return { status: await markAttendance(e, input.mark, sc.staff.fullName) };
    }),

  /** Record pass/fail, email certificate or outcome letter PDF, and keep it downloadable. */
  recordTrainingOutcome: authedQuery
    .input(z.object({
      enrolmentId: z.number(),
      outcome: z.enum(["pass", "fail"]),
      notes: z.string().trim().max(2000).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin", "team_leader");
      const e = await db.from("trainingEnrolments").eq("id", input.enrolmentId).first<TrainingEnrolments>();
      if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "That enrolment no longer exists." });
      return recordTrainingOutcome({
        enrolment: e,
        outcome: input.outcome,
        actor: sc.staff.fullName,
        baseUrl: appUrl(ctx.req),
        notes: input.notes,
      });
    }),

  trainingOutcomeUrl: authedQuery
    .input(z.object({ enrolmentId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, ...RECRUITMENT_ROLES);
      const e = await db.from("trainingEnrolments").eq("id", input.enrolmentId).first<TrainingEnrolments>();
      if (!e?.outcomeFileKey) {
        throw new TRPCError({ code: "NOT_FOUND", message: "No outcome document is stored for this enrolment yet." });
      }
      await audit(sc.staff.fullName, "training_outcome_downloaded", "training_enrolments", e.id, { outcome: e.outcome });
      return {
        url: await trainingOutcomeDownloadUrl(e.outcomeFileKey),
        fileName: e.outcomeFileName ?? "training-outcome.pdf",
        outcome: e.outcome ?? null,
      };
    }),

  resendTrainerEmail: authedQuery
    .input(z.object({ sessionId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const s = await db.from("trainingSessions").eq("id", input.sessionId).first<TrainingSessions>();
      if (!s) throw new TRPCError({ code: "NOT_FOUND" });
      if (!s.trainerEmail) throw new TRPCError({ code: "BAD_REQUEST", message: "This session has no trainer email." });
      if (!s.registerToken) throw new TRPCError({ code: "BAD_REQUEST", message: "Run migration 0005 in Supabase first." });
      const course = await db.from("trainingCourses").eq("id", s.courseId).first<TrainingCourses>();
      await emailTrainer(s, course!, appUrl(ctx.req));
      await audit(sc.staff.fullName, "trainer_email_resent", "training_sessions", s.id);
      return { ok: true };
    }),

  dbsCheckIn: authedQuery
    .input(z.object({
      applicationId: z.number().optional(), sessionId: z.number().optional(),
      certificateNo: z.string().min(4), sightedOriginal: z.literal(true),
      updateServiceChecked: z.boolean(), barredListAdultsChecked: z.literal(true),
      notes: z.string().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      await db.from("dbsVerifications").insert({
        applicationId: input.applicationId ?? null, certificateNo: input.certificateNo,
        sightedOriginal: input.sightedOriginal, updateServiceChecked: input.updateServiceChecked,
        barredListAdultsChecked: input.barredListAdultsChecked,
        verifiedBy: sc.staff.fullName, verifiedAt: new Date(), notes: input.notes ?? null,
      });
      if (input.applicationId) {
        const path: ApplicationStage[] = ["offer_accepted", "training_booked", "online_training_in_progress", "dbs_verified"];
        const app = await db.from("applications").eq("id", input.applicationId).first<Applications>();
        const from = app ? path.indexOf(app.stage as ApplicationStage) : -1;
        if (app && from >= 0) {
          for (let i = from + 1; i < path.length; i++) {
            await pushStage(app.id, path[i], i === path.length - 1 ? sc.staff.fullName : "System");
          }
        }
      }
      await audit(sc.staff.fullName, "dbs_verified_checkin", "dbs_verifications", input.applicationId);
      return { ok: true };
    }),

  /** Mark training complete (does not hire). Attendance/pass also auto-calls this path. */
  markTrainingComplete: authedQuery
    .input(z.object({ applicationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const app = await db.from("applications").eq("id", input.applicationId).first<Applications>();
      if (!app) throw new TRPCError({ code: "NOT_FOUND" });
      if (app.stage === "hired") throw new TRPCError({ code: "BAD_REQUEST", message: "This candidate has already been hired." });
      if (app.stage === "training_complete") return { ok: true, already: true };
      const allowedFrom = ["training_booked", "online_training_in_progress", "dbs_verified"];
      if (!allowedFrom.includes(app.stage)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Training can only be marked complete after the candidate has started training.",
        });
      }
      if (app.stage === "training_booked") {
        await pushStage(app.id, "online_training_in_progress", sc.staff.fullName);
      }
      const cur = await db.from("applications").eq("id", app.id).first<Applications>();
      if (cur && cur.stage !== "training_complete") {
        await pushStage(app.id, "training_complete", sc.staff.fullName);
      }
      await audit(sc.staff.fullName, "training_marked_complete", "applications", input.applicationId);
      return { ok: true };
    }),

  /**
   * Hire a candidate whose training is complete.
   * Requires DBS check-in. Creates/reactivates the staff profile and copies docs/training.
   */
  completeTraining: authedQuery
    .input(z.object({ applicationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      const app = await db.from("applications").eq("id", input.applicationId).first<Applications>();
      if (!app) throw new TRPCError({ code: "NOT_FOUND" });
      const dbs = await db.from("dbsVerifications").eq("applicationId", app.id).first<DbsVerifications>();
      if (!dbs) throw new TRPCError({ code: "BAD_REQUEST", message: "DBS verification at check-in is required before hiring." });
      if (app.stage === "hired") throw new TRPCError({ code: "BAD_REQUEST", message: "This candidate has already been hired." });
      if (!["dbs_verified", "training_complete", "online_training_in_progress", "training_booked"].includes(app.stage)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Record the DBS check and complete training first." });
      }
      // Ensure we land on training_complete before hire so the pipeline column is accurate.
      if (app.stage !== "training_complete") {
        if (app.stage === "training_booked") await pushStage(app.id, "online_training_in_progress", sc.staff.fullName);
        const mid = await db.from("applications").eq("id", app.id).first<Applications>();
        if (mid && mid.stage !== "training_complete" && mid.stage !== "hired") {
          if (mid.stage === "online_training_in_progress" || mid.stage === "dbs_verified") {
            await pushStage(app.id, "training_complete", sc.staff.fullName);
          }
        }
      }
      const cand = (await db.from("candidates").eq("id", app.candidateId).first<Candidates>())!;
      const job = await db.from("jobPostings").eq("id", app.jobPostingId).first<JobPostings>();
      const existing = await db.from("staffProfiles").eq("email", cand.email).first<StaffProfiles>();
      const answers = (app.answers ?? {}) as Record<string, unknown>;
      const earliest = typeof answers.earliest_start === "string" && /^\d{4}-\d{2}-\d{2}/.test(answers.earliest_start)
        ? answers.earliest_start.slice(0, 10)
        : new Date().toISOString().slice(0, 10);
      let staffId: number;
      if (existing) {
        // Never downgrade an existing office account; only reactivate it.
        staffId = Number(existing.id);
        await db.from("staffProfiles").eq("id", staffId).update({ status: "active", deletedAt: null });
      } else {
        const home = cand.postcode ? await geocodePostcode(cand.postcode) : null;
        const [row] = await db.from("staffProfiles").insert<StaffProfiles>({
          lat: home ? String(home.lat) : null, lng: home ? String(home.lng) : null,
          fullName: `${cand.firstName} ${cand.lastName}`, email: cand.email, phone: cand.phone,
          role: "care_worker", jobTitle: job?.title ?? "Care Worker",
          employeeNo: `UC${Date.now().toString().slice(-5)}`,
          startDate: earliest,
          employmentType: job?.employmentType ?? "full_time", contractedHours: "37.5", maxWeeklyHours: "48",
          homePostcode: cand.postcode, drives: cand.hasDrivingLicence ?? false,
          hasVehicle: cand.hasVehicle ?? false, skills: [], languages: ["English"], status: "active",
          avatarColor: "#1477AE",
        });
        staffId = row.id;
      }
      // Sync the applicant availability_grid into rota windows (never invent Mon–Fri 07–15).
      // If they already have coordinator-edited windows, leave them alone.
      await syncStaffAvailabilityFromApplication({
        staffId,
        application: app,
        actorName: sc.staff.fullName,
      });
      // copy compliance docs to staff file
      const docs = await db.from("complianceDocuments")
        .eq("ownerType", "candidate")
        .eq("ownerId", cand.id)
        .eq("status", "verified")
        .many<ComplianceDocuments>();
      for (const d of docs) {
        if (isRemovedComplianceKey(d.requirementKey)) continue;
        await db.from("complianceDocuments").insert({
          ownerType: "staff", ownerId: staffId, requirementKey: d.requirementKey,
          fileName: d.fileName, fileKey: d.fileKey, textValue: d.textValue ?? null,
          status: "verified", verifiedBy: d.verifiedBy,
          verifiedAt: d.verifiedAt,
          expiresAt: isNonExpiringComplianceKey(d.requirementKey) ? null : d.expiresAt,
        });
      }
      // classroom sessions already held count as attended and completed
      const allCourses = await db.from("trainingCourses").many<TrainingCourses>();
      const heldSessions = await db.from("trainingSessions").lte("startsAt", new Date()).many<TrainingSessions>();
      const candEnrolments = await db.from("trainingEnrolments").eq("personType", "candidate").eq("personId", cand.id).many<TrainingEnrolments>();
      for (const e of candEnrolments) {
        if (e.status === "completed" || !e.sessionId || !heldSessions.some((s) => s.id === e.sessionId)) continue;
        const months = allCourses.find((c) => c.id === e.courseId)?.renewEveryMonths;
        const completedAt = new Date();
        let expiresAt: string | null = null;
        if (months) {
          const d = new Date(completedAt);
          d.setMonth(d.getMonth() + months);
          expiresAt = d.toISOString().slice(0, 10);
        }
        await db.from("trainingEnrolments").eq("id", e.id).update({ status: "completed", completedAt, expiresAt });
      }
      // copy training enrolments to staff record
      const enr = await db.from("trainingEnrolments").eq("personType", "candidate").eq("personId", cand.id).many<TrainingEnrolments>();
      for (const e of enr) {
        await db.from("trainingEnrolments").insert({
          courseId: e.courseId, personType: "staff", personId: staffId,
          status: e.status, completedAt: e.completedAt, expiresAt: e.expiresAt,
        });
      }
      // Persist a lasting downloadable PDF of the offer on the candidate profile.
      const offer = await db.from("offerLetters").eq("applicationId", app.id).order("id", "desc").first<OfferLetters>();
      const org = await orgProfile();
      if (offer) {
        try {
          const archived = await archiveOfferOnHire({
            offer,
            candidateId: Number(cand.id),
            candidateName: `${cand.firstName} ${cand.lastName}`,
            orgName: org.name,
            issuedBy: sc.staff.fullName,
          });
          if (archived) {
            // Also keep a verified staff-file copy so it remains accessible after hire.
            const already = await db.from("complianceDocuments")
              .eq("ownerType", "staff").eq("ownerId", staffId).eq("requirementKey", "offer_letter")
              .first<ComplianceDocuments>();
            if (!already) {
              await db.from("complianceDocuments").insert({
                ownerType: "staff", ownerId: staffId, requirementKey: "offer_letter",
                fileName: archived.fileName, fileKey: archived.fileKey, status: "verified",
                verifiedBy: sc.staff.fullName, verifiedAt: new Date(),
              });
            }
          }
        } catch { /* hire still succeeds if storage is briefly unavailable */ }
      }

      const cur = await db.from("applications").eq("id", app.id).first<Applications>();
      if (cur?.stage === "training_complete") await pushStage(app.id, "hired", sc.staff.fullName);
      else if (cur && cur.stage !== "hired") {
        await pushStage(app.id, "hired", sc.staff.fullName, "Hire after training", true);
      }
      await notifyRoles(["admin", "super_admin", "care_coordinator"], {
        type: "hr", title: `${cand.firstName} ${cand.lastName} has joined as ${job?.title ?? "a new starter"}`,
        body: "Compliance documents, offer letter PDF and training copied to the staff file.",
        link: `/staff`,
      });
      await audit(sc.staff.fullName, "candidate_hired", "applications", app.id, { staffId });
      await emailCandidate(app.id, "hired", appUrl(ctx.req));
      return { ok: true, staffId };
    }),

  /** Signed URL to download the stored offer-letter PDF (candidate profile / hired archive). */
  offerLetterUrl: authedQuery
    .input(z.object({ applicationId: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, ...RECRUITMENT_ROLES);
      const app = await db.from("applications").eq("id", input.applicationId).first<Applications>();
      if (!app) throw new TRPCError({ code: "NOT_FOUND" });
      const offer = await db.from("offerLetters").eq("applicationId", app.id).order("id", "desc").first<OfferLetters>();
      if (!offer) throw new TRPCError({ code: "NOT_FOUND", message: "No offer letter for this candidate." });
      const cand = (await db.from("candidates").eq("id", app.candidateId).first<Candidates>())!;
      const org = await orgProfile();
      const stored = await ensureOfferPdfStored({
        offer,
        candidateId: Number(cand.id),
        candidateName: `${cand.firstName} ${cand.lastName}`,
        orgName: org.name,
      });
      await audit(sc.staff.fullName, "offer_letter_downloaded", "offer_letters", offer.id, { applicationId: app.id });
      return { url: await offerPdfDownloadUrl(stored.fileKey), fileName: stored.fileName };
    }),

  /** Central library of documents we issued (offers, certificates) — not candidate uploads. */
  outgoingDocuments: authedQuery
    .input(z.object({
      q: z.string().trim().max(120).optional(),
      kind: z.enum(OUTGOING_KINDS).optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      sync: z.boolean().default(true),
    }).optional())
    .query(async ({ ctx, input }) => {
      requireRole(await getStaff(ctx), "super_admin", "admin", "team_leader");
      if (input?.sync !== false) await syncOutgoingFromSources().catch(() => 0);
      let rows: OutgoingDocuments[] = [];
      try {
        rows = await db.from("outgoingDocuments").order("issuedAt", "desc").many<OutgoingDocuments>();
      } catch {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Run the 0013 SQL in Supabase to enable Outgoing Documents.",
        });
      }
      if (input?.kind) rows = rows.filter((r) => r.kind === input.kind);
      if (input?.from) {
        const from = new Date(input.from).getTime();
        rows = rows.filter((r) => new Date(r.issuedAt).getTime() >= from);
      }
      if (input?.to) {
        const to = new Date(input.to);
        to.setHours(23, 59, 59, 999);
        rows = rows.filter((r) => new Date(r.issuedAt).getTime() <= to.getTime());
      }
      const needle = input?.q?.toLowerCase();
      const cands = await db.from("candidates").many<Candidates>();
      const withNames = rows.map((r) => {
        const cand = r.candidateId != null
          ? cands.find((c) => Number(c.id) === Number(r.candidateId))
          : undefined;
        const candidateName = cand ? `${cand.firstName} ${cand.lastName}` : null;
        return {
          ...r,
          kindLabel: OUTGOING_KIND_LABEL[r.kind as keyof typeof OUTGOING_KIND_LABEL] ?? r.kind.replace(/_/g, " "),
          candidateName,
        };
      });
      if (!needle) return withNames;
      return withNames.filter((r) =>
        r.title.toLowerCase().includes(needle)
        || r.fileName.toLowerCase().includes(needle)
        || (r.candidateName?.toLowerCase().includes(needle) ?? false)
        || (r.issuedBy?.toLowerCase().includes(needle) ?? false)
        || r.kindLabel.toLowerCase().includes(needle));
    }),

  outgoingDocumentUrl: authedQuery
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin", "team_leader");
      const doc = await db.from("outgoingDocuments").eq("id", input.id).first<OutgoingDocuments>();
      if (!doc?.fileKey) throw new TRPCError({ code: "NOT_FOUND", message: "Document not found." });
      await audit(sc.staff.fullName, "outgoing_document_downloaded", "outgoing_documents", doc.id, { kind: doc.kind });
      return { url: await outgoingDocumentUrl(doc.fileKey), fileName: doc.fileName };
    }),

  /** Registered Manager only — set / clear expiry on an issued outgoing document. */
  updateOutgoingDocumentExpiry: authedQuery
    .input(z.object({
      id: z.number(),
      expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      const realRole = (sc.staff.homeRole ?? sc.staff.role) as string;
      if (realRole !== "super_admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only a Registered Manager can update outgoing document expiry dates." });
      }
      const doc = await db.from("outgoingDocuments").eq("id", input.id).first<OutgoingDocuments>();
      if (!doc) throw new TRPCError({ code: "NOT_FOUND", message: "Document not found." });
      try {
        await db.from("outgoingDocuments").eq("id", doc.id).update({ expiresAt: input.expiresAt });
      } catch {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Run the 0028 SQL in Supabase to enable outgoing document expiry dates.",
        });
      }
      await audit(sc.staff.fullName, "outgoing_document_expiry_updated", "outgoing_documents", doc.id, {
        previousExpiresAt: doc.expiresAt ?? null,
        expiresAt: input.expiresAt,
        kind: doc.kind,
      });
      return { ok: true as const, id: Number(doc.id), expiresAt: input.expiresAt };
    }),
});

