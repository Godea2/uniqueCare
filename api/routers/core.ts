import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { createRouter, authedQuery, signedInQuery } from "../middleware";
import { db } from "../db";
import { geocodePostcode } from "../lib/geo";
import { mailProvider, resendQueued, sendEmail, sendTestEmail } from "../lib/mailer";
import {
  STAFF_ROLES,
  type StaffRole,
  type Applications,
  type Appraisals,
  type AuditLog,
  type AutomationRules,
  type Candidates,
  type ClientAssignedWorkers,
  type Clients,
  type ComplianceDocuments,
  type CrmContacts,
  type DbsVerifications,
  type EmailOutbox,
  type Incidents,
  type Notifications,
  type Organisations,
  type StaffAvailability,
  type StaffProfiles,
  type StaffUnavailability,
  type SupervisorNotes,
  type Teams,
  type Tickets,
  type TrainingCourses,
  type TrainingEnrolments,
  type VisitAssignments,
  type Visits,
} from "@db/schema";
import {
  getStaff, requireRole, audit, notify, canManageUsers,
  OFFICE_ROLES, CLIENT_DIRECTORY_ROLES, STAFF_DIRECTORY_ROLES,
} from "../util";
import { authEmailLink, findAuthUserByEmail, provisionAuthUser } from "../lib/gotrue";
import { appUrl, orgProfile } from "../lib/app-url";
import { ensureLocalUser } from "../identity";
import { randomBytes } from "node:crypto";

function tempInvitePassword(): string {
  return `Aa1!${randomBytes(24).toString("base64url")}`;
}

function generateStaffPassword(): string {
  return `Uc${randomBytes(9).toString("base64url")}!9`;
}

function actorMayInvite(staff: StaffProfiles): void {
  if (!canManageUsers(staff)) {
    throw new TRPCError({ code: "FORBIDDEN", message: "You do not have permission to manage user accounts." });
  }
}

export const coreRouter = createRouter({
  /** Current signed-in user's staff profile */
  me: signedInQuery.query(async ({ ctx }) => {
    const { staff } = await getStaff(ctx);
    return staff;
  }),

  /** Staff accounts for User management (inviters only). */
  userAccounts: authedQuery.query(async ({ ctx }) => {
    const sc = await getStaff(ctx);
    actorMayInvite(sc.staff);
    const all = await db.from("staffProfiles").isNull("deletedAt").many<StaffProfiles>();
    return all
      .map((s) => ({
        id: s.id,
        fullName: s.fullName,
        email: s.email,
        role: (s.homeRole ?? s.role) as StaffRole,
        status: s.status,
        canInviteUsers: !!s.canInviteUsers || (s.homeRole ?? s.role) === "super_admin",
        createdAt: s.createdAt,
      }))
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
  }),

  /**
   * Full staff profile detail for Registered Manager (super_admin) only.
   * Omits credentials / auth tokens — never returns passwords.
   */
  userAccountDetail: authedQuery
    .input(z.object({ id: z.number() }))
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      const realRole = (sc.staff.homeRole ?? sc.staff.role) as StaffRole;
      if (realRole !== "super_admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only a Registered Manager can view full user details." });
      }
      const s = await db.from("staffProfiles").eq("id", input.id).isNull("deletedAt").first<StaffProfiles>();
      if (!s) throw new TRPCError({ code: "NOT_FOUND", message: "Account not found." });
      return {
        id: Number(s.id),
        fullName: s.fullName,
        email: s.email,
        phone: s.phone,
        role: (s.homeRole ?? s.role) as StaffRole,
        homeRole: s.homeRole,
        activeRole: s.role,
        status: s.status,
        jobTitle: s.jobTitle,
        employeeNo: s.employeeNo,
        startDate: s.startDate,
        employmentType: s.employmentType,
        contractedHours: s.contractedHours,
        maxWeeklyHours: s.maxWeeklyHours,
        hourlyRate: s.hourlyRate,
        homePostcode: s.homePostcode,
        lat: s.lat,
        lng: s.lng,
        drives: s.drives,
        hasVehicle: s.hasVehicle,
        gender: s.gender,
        languages: s.languages,
        skills: s.skills,
        wtdOptOut: s.wtdOptOut,
        isStudent: s.isStudent,
        workPattern: s.workPattern,
        fixedDayOff: s.fixedDayOff,
        flexibleDayOff: s.flexibleDayOff,
        canInviteUsers: !!s.canInviteUsers || (s.homeRole ?? s.role) === "super_admin",
        avatarColor: s.avatarColor,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      };
    }),

  /**
   * Create a staff login with email + password (no invite email).
   * Auth user is email-confirmed immediately; staff_profiles is active and linked.
   */
  createStaffAccount: authedQuery
    .input(z.object({
      fullName: z.string().trim().min(2).max(120),
      email: z.string().trim().email().max(200),
      role: z.enum(STAFF_ROLES),
      password: z.string().min(8).max(128).optional(),
      canInviteUsers: z.boolean().default(false),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      actorMayInvite(sc.staff);
      const actorRole = (sc.staff.homeRole ?? sc.staff.role) as StaffRole;
      if (actorRole !== "super_admin" && input.role === "super_admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only a Registered Manager can create another Registered Manager." });
      }

      const email = input.email.toLowerCase();
      const password = (input.password?.trim() || generateStaffPassword());
      if (password.length < 8) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Password must be at least 8 characters." });
      }

      const existing = await db.from("staffProfiles").isNull("deletedAt").many<StaffProfiles>();
      if (existing.some((s) => s.email?.trim().toLowerCase() === email)) {
        throw new TRPCError({ code: "CONFLICT", message: "A staff account with this email already exists." });
      }

      const provisioned = await provisionAuthUser({
        email,
        password,
        fullName: input.fullName,
        resetPassword: true,
      });
      if (provisioned.error || !provisioned.user) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: provisioned.error ?? "Could not create the login." });
      }

      const local = await ensureLocalUser(provisioned.user);
      if (!local) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not sync the user record." });
      }

      const grantInvite = input.role === "super_admin" ? true : input.canInviteUsers;
      const [created] = await db.from("staffProfiles").insert<StaffProfiles>({
        userId: local.id,
        fullName: input.fullName,
        email,
        role: input.role,
        jobTitle: input.role === "super_admin" ? "Registered Manager" : null,
        status: "active",
        canInviteUsers: grantInvite,
        contractedHours: "37.5",
        avatarColor: "#0A2E5C",
      });

      await audit(sc.staff.fullName, "staff_account_created", "staff_profile", created.id, {
        email, role: input.role, canInviteUsers: grantInvite, authCreated: !!provisioned.created,
      });
      return { id: created.id, ok: true, email, password, temporaryPassword: !input.password };
    }),

  /** Set / reset another user's password without sending email. */
  setStaffPassword: authedQuery
    .input(z.object({
      id: z.number(),
      password: z.string().min(8).max(128).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      actorMayInvite(sc.staff);
      const target = await db.from("staffProfiles").eq("id", input.id).isNull("deletedAt").first<StaffProfiles>();
      if (!target?.email) throw new TRPCError({ code: "NOT_FOUND", message: "Account not found." });
      const actorRole = (sc.staff.homeRole ?? sc.staff.role) as StaffRole;
      const targetRole = (target.homeRole ?? target.role) as StaffRole;
      if (actorRole !== "super_admin" && targetRole === "super_admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only a Registered Manager can reset another Registered Manager password." });
      }

      const email = target.email.trim().toLowerCase();
      const password = input.password?.trim() || generateStaffPassword();
      const provisioned = await provisionAuthUser({
        email,
        password,
        fullName: target.fullName,
        resetPassword: true,
      });
      if (provisioned.error || !provisioned.user) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: provisioned.error ?? "Could not update the password." });
      }

      const local = await ensureLocalUser(provisioned.user);
      await db.from("staffProfiles").eq("id", target.id).update({
        userId: local?.id ?? target.userId,
        status: target.status === "left" ? target.status : "active",
        email,
      });

      await audit(sc.staff.fullName, "staff_password_set", "staff_profile", target.id, { email });
      return { ok: true, email, password, temporaryPassword: !input.password };
    }),

  /**
   * Legacy email invite (kept for environments where SMTP works). Prefer createStaffAccount.
   */
  inviteStaff: authedQuery
    .input(z.object({
      fullName: z.string().trim().min(2).max(120),
      email: z.string().trim().email().max(200),
      role: z.enum(STAFF_ROLES),
      canInviteUsers: z.boolean().default(false),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      actorMayInvite(sc.staff);
      const actorRole = (sc.staff.homeRole ?? sc.staff.role) as StaffRole;
      if (actorRole !== "super_admin" && input.role === "super_admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only a Registered Manager can invite another Registered Manager." });
      }

      const email = input.email.toLowerCase();
      const existing = await db.from("staffProfiles").isNull("deletedAt").many<StaffProfiles>();
      if (existing.some((s) => s.email?.trim().toLowerCase() === email)) {
        throw new TRPCError({ code: "CONFLICT", message: "A staff account with this email already exists." });
      }
      const authUser = await findAuthUserByEmail(email);
      if (authUser?.email_confirmed_at) {
        throw new TRPCError({ code: "CONFLICT", message: "This email already has a login. Ask them to sign in, or set a password from User management." });
      }

      const grantInvite = input.role === "super_admin" ? true : input.canInviteUsers;
      const [created] = await db.from("staffProfiles").insert<StaffProfiles>({
        userId: null,
        fullName: input.fullName,
        email,
        role: input.role,
        jobTitle: input.role === "super_admin" ? "Registered Manager" : null,
        status: "invited",
        canInviteUsers: grantInvite,
        contractedHours: "37.5",
        avatarColor: "#0A2E5C",
      });

      const redirectTo = `${appUrl(ctx.req)}/auth/set-password`;
      let linkResult = await authEmailLink("signup", email, redirectTo, {
        password: tempInvitePassword(),
        fullName: input.fullName,
      });
      if (linkResult.error && /already registered|already been registered|already exists/i.test(linkResult.error)) {
        linkResult = await authEmailLink("magiclink", email, redirectTo);
      }
      if (linkResult.error || !linkResult.link) {
        await db.from("staffProfiles").eq("id", created.id).update({ deletedAt: new Date().toISOString() });
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: linkResult.error ?? "Could not create the invite link." });
      }

      const org = await orgProfile();
      const first = input.fullName.split(/\s+/)[0] ?? input.fullName;
      const sent = await sendEmail({
        to: email,
        subject: `You're invited to ${org.name} — UniqueCare Connect`,
        body: [
          `Hello ${first},`,
          `${sc.staff.fullName} has created your UniqueCare Connect account for ${org.name}.`,
          "Click the link below to create your password. Once that is done you can sign in anytime with this email and password.",
          linkResult.link,
          "The link expires in about 1 hour and can only be used once. If you were not expecting this, you can ignore the email.",
          org.signOff,
        ].join("\n\n"),
        kind: "staff_invite",
        privateLink: true,
        relatedType: "staff_profile",
        relatedId: created.id,
      });
      if (!sent.delivered) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Invite email could not be sent. Use Create account with a password instead (no email required).",
        });
      }

      await audit(sc.staff.fullName, "staff_invited", "staff_profile", created.id, {
        email, role: input.role, canInviteUsers: grantInvite,
      });
      return { id: created.id, ok: true };
    }),

  resendStaffInvite: authedQuery
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      actorMayInvite(sc.staff);
      const target = await db.from("staffProfiles").eq("id", input.id).isNull("deletedAt").first<StaffProfiles>();
      if (!target?.email) throw new TRPCError({ code: "NOT_FOUND" });
      if (target.status !== "invited" && target.status !== "pending") {
        throw new TRPCError({ code: "BAD_REQUEST", message: "This person already has access. They can use Forgot password if needed." });
      }
      const email = target.email.trim().toLowerCase();
      const redirectTo = `${appUrl(ctx.req)}/auth/set-password`;
      let linkResult = await authEmailLink("magiclink", email, redirectTo);
      if (linkResult.error) {
        linkResult = await authEmailLink("signup", email, redirectTo, {
          password: tempInvitePassword(),
          fullName: target.fullName,
        });
      }
      if (linkResult.error || !linkResult.link) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: linkResult.error ?? "Could not create the invite link." });
      }
      const org = await orgProfile();
      const sent = await sendEmail({
        to: email,
        subject: `Your invite to ${org.name} — UniqueCare Connect`,
        body: [
          `Hello ${target.fullName.split(/\s+/)[0] ?? target.fullName},`,
          "Here is a fresh link to set your UniqueCare Connect password:",
          linkResult.link,
          "The link expires in about 1 hour and can only be used once.",
          org.signOff,
        ].join("\n\n"),
        kind: "staff_invite",
        privateLink: true,
        relatedType: "staff_profile",
        relatedId: target.id,
      });
      if (!sent.delivered) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not send the invite email." });
      }
      await audit(sc.staff.fullName, "staff_invite_resent", "staff_profile", target.id);
      return { ok: true };
    }),

  /** Grant or revoke invite rights; deactivate (left) accounts. */
  updateUserAccess: authedQuery
    .input(z.object({
      id: z.number(),
      role: z.enum(STAFF_ROLES).optional(),
      canInviteUsers: z.boolean().optional(),
      status: z.enum(["active", "onboarding", "invited", "pending", "left"]).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      actorMayInvite(sc.staff);
      const actorRole = (sc.staff.homeRole ?? sc.staff.role) as StaffRole;
      const target = await db.from("staffProfiles").eq("id", input.id).isNull("deletedAt").first<StaffProfiles>();
      if (!target) throw new TRPCError({ code: "NOT_FOUND" });
      const targetRole = (target.homeRole ?? target.role) as StaffRole;
      if (actorRole !== "super_admin" && (targetRole === "super_admin" || input.role === "super_admin")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only a Registered Manager can change Registered Manager accounts." });
      }
      if (target.id === sc.staff.id && (input.status === "left" || (input.role && input.role !== actorRole))) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot lock yourself out or demote your own account here." });
      }
      if (targetRole === "super_admin" && (input.status === "left" || (input.role && input.role !== "super_admin"))) {
        const managers = await db.from("staffProfiles").isNull("deletedAt").many<StaffProfiles>();
        const remaining = managers.filter((m) => m.id !== target.id && (m.homeRole ?? m.role) === "super_admin" && m.status !== "left");
        if (remaining.length === 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "At least one Registered Manager must remain." });
        }
      }
      const patch: Partial<StaffProfiles> = {};
      if (input.role) { patch.role = input.role; patch.homeRole = null; }
      if (input.status) patch.status = input.status;
      if (input.canInviteUsers !== undefined) {
        patch.canInviteUsers = input.role === "super_admin" || (patch.role ?? targetRole) === "super_admin"
          ? true
          : input.canInviteUsers;
      }
      await db.from("staffProfiles").eq("id", input.id).update(patch);
      await audit(sc.staff.fullName, "user_access_updated", "staff_profile", input.id, {
        before: { role: target.role, status: target.status, canInviteUsers: target.canInviteUsers },
        after: patch,
      });
      return { ok: true };
    }),

  /**
   * "View as" role switching for managers. The real role is kept in homeRole
   * so a manager previewing as a care worker can always switch back.
   */
  setRole: authedQuery
    .input(z.object({ role: z.enum(STAFF_ROLES) }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      const realRole = sc.staff.homeRole ?? sc.staff.role;
      if (realRole !== "super_admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only the Registered Manager can preview the app as another role." });
      }
      await db.from("staffProfiles").eq("id", sc.staff.id).update({
        role: input.role,
        homeRole: input.role === realRole ? null : realRole,
      });
      await audit(sc.staff.fullName, "role_preview", "staff_profile", sc.staff.id, { as: input.role, realRole });
      return { ok: true };
    }),

  /** Approve, change role/status or update the job details of a staff member. */
  updateStaff: authedQuery
    .input(z.object({
      id: z.number(),
      role: z.enum(STAFF_ROLES).optional(),
      status: z.enum(["active", "onboarding", "pending", "left"]).optional(),
      jobTitle: z.string().trim().max(120).optional(),
      contractedHours: z.number().min(0).max(60).optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      const actorRole = sc.staff.homeRole ?? sc.staff.role;
      if (actorRole !== "super_admin" && actorRole !== "admin") {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only managers can change staff accounts." });
      }
      const target = await db.from("staffProfiles").eq("id", input.id).first<StaffProfiles>();
      if (!target) throw new TRPCError({ code: "NOT_FOUND" });
      const targetRole = target.homeRole ?? target.role;
      if (actorRole !== "super_admin" && (targetRole === "super_admin" || input.role === "super_admin")) {
        throw new TRPCError({ code: "FORBIDDEN", message: "Only a Registered Manager can change Registered Manager accounts." });
      }
      if (target.id === sc.staff.id && (input.status && input.status !== "active" || input.role && input.role !== actorRole)) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "You cannot change your own role or lock your own account." });
      }
      if (targetRole === "super_admin" && (input.status === "left" || (input.role && input.role !== "super_admin"))) {
        const managers = await db.from("staffProfiles").isNull("deletedAt").many<StaffProfiles>();
        const remaining = managers.filter((m) => m.id !== target.id && (m.homeRole ?? m.role) === "super_admin" && m.status !== "left");
        if (remaining.length === 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "At least one Registered Manager must remain." });
        }
      }
      const patch: Partial<StaffProfiles> = {};
      if (input.role) { patch.role = input.role; patch.homeRole = null; }
      if (input.status) patch.status = input.status;
      if (input.jobTitle !== undefined) patch.jobTitle = input.jobTitle || null;
      if (input.contractedHours !== undefined) patch.contractedHours = String(input.contractedHours);
      if (input.status === "active" && !target.startDate) patch.startDate = new Date().toISOString().slice(0, 10);
      await db.from("staffProfiles").eq("id", input.id).update(patch);
      await audit(sc.staff.fullName, "staff_updated", "staff_profile", input.id, {
        before: { role: target.role, status: target.status, jobTitle: target.jobTitle },
        after: patch,
      });
      if (target.status === "pending" && input.status === "active") {
        await notify({
          staffId: target.id, type: "account_approved", title: "Your account has been approved",
          body: "You can now sign in to UniqueCare Connect with your email and password.", link: "/",
        });
      }
      return { ok: true };
    }),

  updateMyProfile: signedInQuery
    .input(z.object({
      fullName: z.string().min(2).optional(),
      phone: z.string().optional(),
      homePostcode: z.string().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      const patch: Partial<StaffProfiles> = { ...input };
      if (input.homePostcode !== undefined) {
        const home = input.homePostcode.trim() ? await geocodePostcode(input.homePostcode) : null;
        if (input.homePostcode.trim() && !home) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "That postcode wasn't recognised." });
        }
        patch.homePostcode = input.homePostcode.trim().toUpperCase() || null;
        patch.lat = home ? String(home.lat) : null;
        patch.lng = home ? String(home.lng) : null;
      }
      await db.from("staffProfiles").eq("id", sc.staff.id).update(patch);
      return { ok: true };
    }),

  staffList: authedQuery.query(async ({ ctx }) => {
    const sc = await getStaff(ctx);
    const all = await db.from("staffProfiles").isNull("deletedAt").many<StaffProfiles>();
    // Limited directory projection for non-privileged roles: no contact, pay or hours fields
    const privileged = ["super_admin", "admin", "care_coordinator", "team_leader", "supervisor"].includes(sc.staff.role);
    if (privileged) return all;
    return all.map((s) => ({
      id: s.id,
      fullName: s.fullName,
      jobTitle: s.jobTitle,
      role: s.role,
      avatarColor: s.avatarColor,
      status: s.status,
    }));
  }),

  /** Full staff 360° profile: HR, compliance, training, availability, clients, recent visits */
  staffDetail: authedQuery
    .input(z.object({ id: z.number() }))
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      const staff = await db.from("staffProfiles").eq("id", input.id).first<StaffProfiles>();
      if (!staff || staff.deletedAt) throw new TRPCError({ code: "NOT_FOUND", message: "Staff member not found" });
      const isSelf = Number(sc.staff.id) === Number(staff.id);
      // Use acting role so "view as" care worker only sees own profile.
      const privileged = ["super_admin", "admin", "care_coordinator", "team_leader", "supervisor"].includes(sc.staff.role);
      if (!isSelf && !privileged) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You can only view your own profile" });
      }

      const [
        availability, unavailability, compliance, dbs, enrolments, courses,
        appraisalRows, notesRows, assignedWorkerRows, clientRows, asgRows, visitRows,
      ] = await Promise.all([
        db.from("staffAvailability").eq("staffId", staff.id).many<StaffAvailability>(),
        db.from("staffUnavailability").eq("staffId", staff.id).order("startsAt", "desc").many<StaffUnavailability>(),
        db.from("complianceDocuments").eq("ownerType", "staff").eq("ownerId", staff.id).many<ComplianceDocuments>(),
        db.from("dbsVerifications").eq("staffId", staff.id).many<DbsVerifications>(),
        db.from("trainingEnrolments").eq("personType", "staff").eq("personId", staff.id).many<TrainingEnrolments>(),
        db.from("trainingCourses").many<TrainingCourses>(),
        db.from("appraisals").eq("staffId", staff.id).order("createdAt", "desc").many<Appraisals>(),
        db.from("supervisorNotes").eq("staffId", staff.id).order("createdAt", "desc").limit(30).many<SupervisorNotes>(),
        db.from("clientAssignedWorkers").eq("staffId", staff.id).many<ClientAssignedWorkers>(),
        db.from("clients").many<Clients>(),
        db.from("visitAssignments").eq("staffId", staff.id).in("status", ["assigned", "accepted"]).many<VisitAssignments>(),
        db.from("visits").order("scheduledStart", "desc").limit(500).many<Visits>(),
      ]);

      const myVisits = visitRows
        .filter((v) => asgRows.some((a) => a.visitId === v.id))
        .slice(0, 25)
        .map((v) => ({ ...v, client: clientRows.find((c) => c.id === v.clientId) ?? null }));
      const visibleNotes = isSelf ? notesRows.filter((n) => n.visibleToStaff) : notesRows;

      return {
        staff, availability, unavailability,
        compliance, dbs,
        training: enrolments.map((e) => ({ ...e, course: courses.find((c) => c.id === e.courseId) ?? null })),
        appraisals: appraisalRows,
        supervisorNotes: visibleNotes,
        assignedClients: assignedWorkerRows.map((w) => ({
          ...w, client: clientRows.find((c) => c.id === w.clientId) ?? null,
        })),
        recentVisits: myVisits,
      };
    }),

  /** Chronological HR history timeline for a staff member */
  staffHistory: authedQuery
    .input(z.object({ id: z.number() }))
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      const isSelf = Number(sc.staff.id) === input.id;
      const privileged = ["super_admin", "admin", "care_coordinator", "team_leader", "supervisor"].includes(sc.staff.role);
      if (!isSelf && !privileged) throw new TRPCError({ code: "FORBIDDEN" });

      const [auditRows, notesRows, appraisalRows, incidentRows, unavailRows] = await Promise.all([
        db.from("auditLog").eq("entityType", "staff_profile").eq("entityId", String(input.id))
          .order("at", "desc").limit(50).many<AuditLog>(),
        db.from("supervisorNotes").eq("staffId", input.id).order("createdAt", "desc").limit(30).many<SupervisorNotes>(),
        db.from("appraisals").eq("staffId", input.id).order("createdAt", "desc").limit(20).many<Appraisals>(),
        db.from("incidents").eq("staffId", input.id).order("occurredAt", "desc").limit(20).many<Incidents>(),
        db.from("staffUnavailability").eq("staffId", input.id).order("startsAt", "desc").limit(30).many<StaffUnavailability>(),
      ]);

      const items: { at: string; kind: string; title: string; detail: string | null }[] = [];
      for (const a of auditRows) {
        items.push({
          at: a.at, kind: "audit",
          title: a.action.replaceAll("_", " "),
          detail: a.actorName ? `by ${a.actorName}` : null,
        });
      }
      for (const n of notesRows) {
        if (isSelf && !n.visibleToStaff) continue;
        items.push({
          at: n.createdAt, kind: "supervision",
          title: `Supervision note (${n.noteType.replaceAll("_", " ")})`,
          detail: n.strengths ?? n.transcript ?? null,
        });
      }
      for (const a of appraisalRows) {
        items.push({
          at: a.createdAt, kind: "appraisal",
          title: `Appraisal ${a.periodStart} → ${a.periodEnd}`,
          detail: `Status: ${a.status}`,
        });
      }
      for (const i of incidentRows) {
        items.push({
          at: i.occurredAt, kind: "incident",
          title: `Incident: ${i.category}`,
          detail: `${i.severity} — ${i.status}`,
        });
      }
      for (const u of unavailRows) {
        items.push({
          at: u.createdAt, kind: "leave",
          title: `${u.reason.replaceAll("_", " ")} (${u.status})`,
          detail: `${new Date(u.startsAt).toLocaleDateString("en-GB")} → ${new Date(u.endsAt).toLocaleDateString("en-GB")}`,
        });
      }
      return items.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
    }),

  /** Update work pattern / student status / hours (coordinator+) */
  updateStaffPattern: authedQuery
    .input(z.object({
      id: z.number(),
      workPattern: z.enum(["six_day", "five_day_flex"]).optional(),
      fixedDayOff: z.number().min(0).max(6).nullable().optional(),
      flexibleDayOff: z.number().min(0).max(6).nullable().optional(),
      isStudent: z.boolean().optional(),
      contractedHours: z.number().min(0).max(60).optional(),
      maxWeeklyHours: z.number().min(0).max(60).optional(),
      jobTitle: z.string().optional(),
      employmentType: z.enum(["full_time", "part_time", "zero_hours", "bank"]).optional(),
      hourlyRate: z.number().min(0).max(500).nullable().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin", "care_coordinator");
      const set: Partial<StaffProfiles> = {};
      if (input.workPattern !== undefined) set.workPattern = input.workPattern;
      if (input.fixedDayOff !== undefined) set.fixedDayOff = input.fixedDayOff;
      if (input.flexibleDayOff !== undefined) set.flexibleDayOff = input.flexibleDayOff;
      if (input.isStudent !== undefined) {
        set.isStudent = input.isStudent;
        if (input.isStudent) set.maxWeeklyHours = "20";
      }
      if (input.contractedHours !== undefined) set.contractedHours = String(input.contractedHours);
      if (input.maxWeeklyHours !== undefined) set.maxWeeklyHours = String(input.maxWeeklyHours);
      if (input.jobTitle !== undefined) set.jobTitle = input.jobTitle;
      if (input.employmentType !== undefined) set.employmentType = input.employmentType;
      if (input.hourlyRate !== undefined) set.hourlyRate = input.hourlyRate == null ? null : String(input.hourlyRate);
      if (Object.keys(set).length === 0) return { ok: true };
      const existing = await db.from("staffProfiles").eq("id", input.id).first<StaffProfiles>();
      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Staff member not found" });
      const nextPattern = set.workPattern ?? existing.workPattern ?? "six_day";
      const nextFixed = set.fixedDayOff !== undefined ? set.fixedDayOff : existing.fixedDayOff;
      const nextFlex = set.flexibleDayOff !== undefined ? set.flexibleDayOff : existing.flexibleDayOff;
      if (
        nextPattern === "five_day_flex"
        && nextFixed != null && nextFlex != null
        && Number(nextFixed) === Number(nextFlex)
      ) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Fixed and flexible days off must be different." });
      }
      await db.from("staffProfiles").eq("id", input.id).update(set);
      await audit(sc.staff.fullName, "staff_pattern_updated", "staff_profile", input.id, set);
      return { ok: true };
    }),

  teams: authedQuery.query(async () => db.from("teams").many<Teams>()),

  organisation: authedQuery.query(async ({ ctx }) => {
    requireRole(await getStaff(ctx), ...OFFICE_ROLES);
    return (await db.from("organisations").first<Organisations>()) ?? null;
  }),

  updateOrganisation: authedQuery
    .input(z.object({
      name: z.string().min(2).optional(),
      address: z.string().optional(),
      cqcLocationId: z.string().optional(),
      screeningThreshold: z.number().min(50).max(100).optional(),
      signatoryName: z.string().trim().max(120).optional(),
      signatoryTitle: z.string().trim().max(120).optional(),
      /** Visit clock-in/out geofence radius in metres (1–100). Default 3. */
      geofenceRadiusM: z.number().min(1).max(100).optional(),
      /** When true, carers with expired/missing DBS or right-to-work cannot be assigned. */
      blockRotaOnExpiredMandatory: z.boolean().optional(),
    }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin");
      let org = await db.from("organisations").first<Organisations>();
      if (!org) {
        await db.from("organisations").insert({
          name: input.name ?? "Unique Care UK",
          settings: { timezone: "Europe/London", screeningThreshold: 85, geofenceRadiusM: 3 },
        });
        org = (await db.from("organisations").first<Organisations>())!;
      }
      const settings: Record<string, unknown> = { ...((org.settings as Record<string, unknown> | null) ?? {}) };
      if (input.screeningThreshold) settings.screeningThreshold = input.screeningThreshold;
      if (input.signatoryName !== undefined) settings.signatoryName = input.signatoryName;
      if (input.signatoryTitle !== undefined) settings.signatoryTitle = input.signatoryTitle;
      if (input.geofenceRadiusM !== undefined) settings.geofenceRadiusM = input.geofenceRadiusM;
      if (input.blockRotaOnExpiredMandatory !== undefined) {
        settings.blockRotaOnExpiredMandatory = input.blockRotaOnExpiredMandatory;
      }
      await db.from("organisations").eq("id", org.id).update({
        name: input.name ?? org.name,
        address: input.address ?? org.address,
        cqcLocationId: input.cqcLocationId ?? org.cqcLocationId,
        settings: settings as never,
      });
      await audit(sc.staff.fullName, "organisation_updated", "organisations", org.id, input);
      return { ok: true };
    }),

  // ── Notifications ──
  myNotifications: authedQuery.query(async ({ ctx }) => {
    const sc = await getStaff(ctx);
    return db.from("notifications").eq("staffId", sc.staff.id).order("createdAt", "desc").limit(50).many<Notifications>();
  }),
  markNotificationRead: authedQuery
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      await db.from("notifications").eq("id", input.id).eq("staffId", sc.staff.id).update({ readAt: new Date() });
      return { ok: true };
    }),
  markAllRead: authedQuery.mutation(async ({ ctx }) => {
    const sc = await getStaff(ctx);
    await db.from("notifications").eq("staffId", sc.staff.id).isNull("readAt").update({ readAt: new Date() });
    return { ok: true };
  }),

  // ── Role-aware dashboard stats ──
  dashboard: authedQuery.query(async ({ ctx }) => {
    const sc = await getStaff(ctx);
    const now = new Date();
    const todayStart = new Date(now); todayStart.setHours(0, 0, 0, 0);
    const weekEnd = new Date(todayStart.getTime() + 7 * 864e5);
    const in30 = new Date(now.getTime() + 30 * 864e5);

    const openTickets = await db.from("tickets").notIn("status", ["resolved", "closed"]).count();
    const myTickets = await db.from("tickets").eq("assigneeId", sc.staff.id).notIn("status", ["resolved", "closed"]).count();
    const unfilled = await db.from("visits").eq("status", "unassigned").gte("scheduledStart", todayStart).lte("scheduledStart", weekEnd).count();
    const newApplicants = await db.from("applications").eq("stage", "applied").count();
    const docsToVerify = await db.from("complianceDocuments").eq("status", "uploaded").count();
    const expiringCompliance = await db.from("complianceDocuments").eq("status", "verified").lte("expiresAt", in30.toISOString().slice(0, 10)).count();
    const reviewsDue = await db.from("planReviews").in("status", ["due", "overdue"]).count();
    const overdueReviews = await db.from("planReviews").eq("status", "overdue").count();
    const myOpenTasks = await db.from("tasks").eq("assigneeId", sc.staff.id).eq("status", "open").count();
    const liveJobs = await db.from("jobPostings").eq("status", "live").count();
    const activeClients = await db.from("clients").eq("status", "active").count();
    const activeStaff = await db.from("staffProfiles").eq("status", "active").count();
    const safeguardingOpen = await db.from("tickets").eq("category", "safeguarding_concern").notIn("status", ["resolved", "closed"]).count();

    // coverage for current week
    const monday = new Date(todayStart);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const weekVisits = await db.from("visits").gte("scheduledStart", monday).lte("scheduledStart", weekEnd).many<Visits>();
    const filled = weekVisits.filter((v) => !["unassigned", "partially_assigned"].includes(v.status)).length;
    const coverage = weekVisits.length ? Math.round((filled / weekVisits.length) * 100) : 100;

    return {
      role: sc.staff.role, name: sc.staff.fullName,
      openTickets, myTickets, unfilled, newApplicants, docsToVerify,
      expiringCompliance, reviewsDue, overdueReviews, myOpenTasks,
      liveJobs, activeClients, activeStaff, safeguardingOpen,
      weekVisits: weekVisits.length, coverage,
    };
  }),

  // ── Global search (Ctrl+K) ──
  globalSearch: authedQuery
    .input(z.object({ q: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      const role = sc.staff.role;
      const seesCandidates = ["super_admin", "admin", "team_leader", "interview_panel"].includes(role);
      const seesStaffDirectory = STAFF_DIRECTORY_ROLES.includes(role as typeof STAFF_DIRECTORY_ROLES[number]);
      const seesClients = CLIENT_DIRECTORY_ROLES.includes(role as typeof CLIENT_DIRECTORY_ROLES[number]);
      const seesCrm = ["super_admin", "admin", "crm_agent", "care_coordinator", "team_leader"].includes(role);
      const q = `%${input.q.replace(/[%_\\]/g, "\\$&")}%`;
      const [clientRowsRaw, staffRowsRaw, contactRowsRaw, ticketRowsRaw, candidateRows] = await Promise.all([
        seesClients
          ? db.from("clients").or([
            { op: "like", field: "firstName", value: q },
            { op: "like", field: "lastName", value: q },
            { op: "like", field: "clientRef", value: q },
            { op: "like", field: "postcode", value: q },
          ]).limit(5).many<Clients>()
          : Promise.resolve([] as Clients[]),
        db.from("staffProfiles").or([
          { op: "like", field: "fullName", value: q },
          { op: "like", field: "email", value: q },
        ]).limit(5).many<StaffProfiles>(),
        seesCrm
          ? db.from("crmContacts").or([
            { op: "like", field: "firstName", value: q },
            { op: "like", field: "lastName", value: q },
            { op: "like", field: "phone", value: q },
            { op: "like", field: "email", value: q },
          ]).limit(5).many<CrmContacts>()
          : Promise.resolve([] as CrmContacts[]),
        seesCrm
          ? db.from("tickets").or([
            { op: "like", field: "ticketNo", value: q },
            { op: "like", field: "subject", value: q },
          ]).limit(5).many<Tickets>()
          : Promise.resolve([] as Tickets[]),
        seesCandidates
          ? db.from("candidates").or([
            { op: "like", field: "firstName", value: q },
            { op: "like", field: "lastName", value: q },
            { op: "like", field: "email", value: q },
            { op: "like", field: "phone", value: q },
          ]).limit(5).many<Candidates>()
          : Promise.resolve([] as Candidates[]),
      ]);
      const staffRows = seesStaffDirectory
        ? staffRowsRaw
        : staffRowsRaw.filter((s) => Number(s.id) === Number(sc.staff.id));
      const apps = candidateRows.length
        ? await db.from("applications").in("candidateId", candidateRows.map((c) => c.id)).order("createdAt", "desc").many<Applications>()
        : [];
      return {
        clients: clientRowsRaw, staff: staffRows, contacts: contactRowsRaw,
        tickets: ticketRowsRaw,
        candidates: candidateRows.map((c) => ({
          ...c,
          applicationId: apps.find((a) => a.candidateId === c.id)?.id ?? null,
        })),
      };
    }),

  // ── Audit log (super_admin) ──
  auditLog: authedQuery
    .input(z.object({ entityType: z.string().optional(), limit: z.number().default(100) }))
    .query(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      let query = db.from("auditLog").order("at", "desc").limit(input.limit);
      if (input.entityType) query = query.eq("entityType", input.entityType);
      return query.many<AuditLog>();
    }),

  // ── Automation rules ──
  automationRules: authedQuery.query(async ({ ctx }) => {
    requireRole(await getStaff(ctx), ...OFFICE_ROLES);
    return db.from("automationRules").many<AutomationRules>();
  }),
  toggleAutomation: authedQuery
    .input(z.object({ id: z.number(), enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin");
      await db.from("automationRules").eq("id", input.id).update({ enabled: input.enabled });
      await audit(sc.staff.fullName, input.enabled ? "automation_enabled" : "automation_disabled", "automation_rules", input.id);
      return { ok: true };
    }),

  emailStatus: authedQuery.query(async ({ ctx }) => {
    requireRole(await getStaff(ctx), "super_admin", "admin");
    const queued = await db.from("emailOutbox").eq("status", "queued").order("id", "desc").limit(50).many<EmailOutbox>();
    const recent = await db.from("emailOutbox").order("id", "desc").limit(15).many<EmailOutbox>();
    const lastFailure = await db.from("auditLog").eq("action", "email_queued").order("id", "desc").limit(1).first<AuditLog>();
    const failureDetail = (lastFailure?.detail ?? null) as { error?: string; to?: string } | null;
    return {
      ...mailProvider(),
      queued,
      recent,
      lastError: failureDetail?.error
        ? { message: failureDetail.error, to: failureDetail.to ?? null, at: lastFailure!.at }
        : null,
    };
  }),

  resendQueuedEmails: authedQuery
    .input(z.object({ ids: z.array(z.number()).max(50).optional() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      return resendQueued(sc.staff.fullName, input.ids);
    }),

  discardQueuedEmail: authedQuery
    .input(z.object({ id: z.number() }))
    .mutation(async ({ ctx, input }) => {
      const sc = await getStaff(ctx);
      requireRole(sc, "super_admin", "admin");
      await db.from("emailOutbox").eq("id", input.id).eq("status", "queued").update({ status: "discarded" });
      await audit(sc.staff.fullName, "email_discarded", "email_outbox", input.id);
      return { ok: true };
    }),

  sendTestEmail: authedQuery.mutation(async ({ ctx }) => {
    const sc = await getStaff(ctx);
    requireRole(sc, "super_admin", "admin");
    const to = sc.staff.email ?? sc.user.email;
    if (!to) throw new TRPCError({ code: "BAD_REQUEST", message: "Your account has no email address." });
    const result = await sendTestEmail(to, sc.staff.fullName);
    if (!result.ok) throw new TRPCError({ code: "BAD_REQUEST", message: `Test email to ${to} failed: ${result.error}` });
    return { to };
  }),
});
