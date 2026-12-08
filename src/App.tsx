import { Routes, Route, Navigate, useParams } from "react-router";
import AppLayout from "./components/AppLayout";
import RequireRoles from "./components/RequireRoles";
import Login from "./pages/Login";
import ForgotPassword from "./pages/ForgotPassword";
import SetPassword from "./pages/SetPassword";
import NotFound from "./pages/NotFound";
import Dashboard from "./pages/Dashboard";

import Jobs from "./pages/recruitment/Jobs";
import ApplicationForms from "./pages/recruitment/ApplicationForms";
import Pipeline from "./pages/recruitment/Pipeline";
import CandidateDetail from "./pages/recruitment/CandidateDetail";
import Interviews from "./pages/recruitment/Interviews";
import ComplianceQueue from "./pages/recruitment/ComplianceQueue";
import OutgoingDocuments from "./pages/recruitment/OutgoingDocuments";
import OfferDocuments from "./pages/recruitment/OfferDocuments";
import Training from "./pages/recruitment/Training";

import StaffDirectory from "./pages/staff/StaffDirectory";
import StaffDetail from "./pages/staff/StaffDetail";
import ComplianceMatrix from "./pages/staff/ComplianceMatrix";
import ExpiryDashboard from "./pages/staff/ExpiryDashboard";
import Supervision from "./pages/staff/Supervision";
import Appraisals from "./pages/staff/Appraisals";

import ClientDirectory from "./pages/clients/ClientDirectory";
import ClientDetail from "./pages/clients/ClientDetail";
import PlanEditor from "./pages/clients/PlanEditor";
import ChangeEvents from "./pages/clients/ChangeEvents";

import WeekPlanner from "./pages/rota/WeekPlanner";
import Reassignments from "./pages/rota/Reassignments";
import MyRota from "./pages/rota/MyRota";
import Timesheets from "./pages/rota/Timesheets";

import Tickets from "./pages/crm/Tickets";
import TicketDetail from "./pages/crm/TicketDetail";
import Contacts from "./pages/crm/Contacts";
import ContactDetail from "./pages/crm/ContactDetail";
import Tasks from "./pages/crm/Tasks";
import CrmReports from "./pages/crm/CrmReports";

import Readiness from "./pages/cqc/Readiness";
import CareSupportPlans from "./pages/cqc/CareSupportPlans";
import PlanReviews from "./pages/cqc/PlanReviews";
import ReviewEditor from "./pages/cqc/ReviewEditor";
import Incidents from "./pages/cqc/Incidents";
import InspectionPack from "./pages/cqc/InspectionPack";

import Settings from "./pages/system/Settings";
import AuditLog from "./pages/system/AuditLog";
import UserManagement from "./pages/system/UserManagement";

import WebsiteOverview from "./pages/website/Overview";
import WebsiteEnquiries from "./pages/website/Enquiries";
import WebsiteReviews from "./pages/website/Reviews";
import WebsiteApplications from "./pages/website/Applications";
import WebsiteSubscribers from "./pages/website/Subscribers";
import WebsiteNewsletters from "./pages/website/Newsletters";
import WebsitePosts from "./pages/website/Posts";
import WebsiteSiteSettings from "./pages/website/SiteSettings";
import WebsiteCmsServices from "./pages/website/CmsServices";
import WebsiteCmsAreas from "./pages/website/CmsAreas";
import WebsitePageSections from "./pages/website/PageSections";
import WebsiteBrandTheme from "./pages/website/BrandTheme";
import WebsiteMediaLibrary from "./pages/website/MediaLibrary";
import WebsiteBranches from "./pages/website/Branches";
import WebsiteNavigation from "./pages/website/Navigation";
import WebsiteCertifications from "./pages/website/Certifications";
import WebsiteAudit from "./pages/website/Audit";
import WebsiteAiAssistant from "./pages/website/AiAssistant";
import WebsiteAiKnowledge from "./pages/website/AiKnowledge";
import WebsiteAiPrompt from "./pages/website/AiPrompt";
import WebsiteAiTest from "./pages/website/AiTest";

import Careers from "./pages/public/Careers";
import Apply from "./pages/public/Apply";
import Portal from "./pages/public/Portal";
import TrainingRegister from "./pages/public/TrainingRegister";

import {
  OFFICE_ROLES,
  RECRUITMENT_ROLES,
  INTERVIEW_ROLES,
  STAFF_DIRECTORY_ROLES,
  COMPLIANCE_MATRIX_ROLES,
  CLIENT_DIRECTORY_ROLES,
  ROTA_PLANNER_ROLES,
  TIMESHEET_ROLES,
  PAYROLL_VIEW_ROLES,
  CQC_READINESS_ROLES,
  CQC_INCIDENT_ROLES,
  CQC_PLAN_ROLES,
} from "./lib/roles";
import type { StaffRole } from "@db/schema";

const SUPERVISION_ROLES: StaffRole[] = ["super_admin", "admin", "team_leader", "supervisor"];
const CRM_ROLES: StaffRole[] = ["super_admin", "admin", "crm_agent", "care_coordinator", "team_leader"];
const CRM_REPORT_ROLES: StaffRole[] = ["super_admin", "admin", "team_leader", "crm_agent", "care_coordinator"];
const ALL_ROLES: StaffRole[] = [
  "super_admin", "admin", "care_coordinator", "team_leader", "supervisor",
  "interview_panel", "care_worker", "crm_agent",
];

/** Preserve :id when redirecting legacy /clients/plans/:id → /cqc/plans/:id */
function RedirectPlanEditor() {
  const { id } = useParams();
  return <Navigate to={`/cqc/plans/${id}`} replace />;
}

function P({ children }: { children: React.ReactNode }) {
  return <AppLayout>{children}</AppLayout>;
}

function Guard({ roles, children }: { roles: StaffRole[]; children: React.ReactNode }) {
  return (
    <P>
      <RequireRoles roles={roles}>{children}</RequireRoles>
    </P>
  );
}

export default function App() {
  return (
    <Routes>
      {/* Public */}
      <Route path="/login" element={<Login />} />
      <Route path="/signup" element={<Navigate to="/login" replace />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/auth/set-password" element={<SetPassword />} />
      <Route path="/careers" element={<Careers />} />
      <Route path="/apply/:slug" element={<Apply />} />
      <Route path="/careers/apply/:slug" element={<Apply />} />
      <Route path="/portal/:token" element={<Portal />} />
      <Route path="/training/register/:token" element={<TrainingRegister />} />

      {/* Authenticated app */}
      <Route path="/" element={<Guard roles={ALL_ROLES}><Dashboard /></Guard>} />
      <Route path="/recruitment/jobs" element={<Guard roles={RECRUITMENT_ROLES}><Jobs /></Guard>} />
      <Route path="/recruitment/forms" element={<Guard roles={RECRUITMENT_ROLES}><ApplicationForms /></Guard>} />
      <Route path="/recruitment/pipeline" element={<Guard roles={RECRUITMENT_ROLES}><Pipeline /></Guard>} />
      <Route path="/recruitment/pipeline/:id" element={<Guard roles={RECRUITMENT_ROLES}><CandidateDetail /></Guard>} />
      <Route path="/recruitment/interviews" element={<Guard roles={INTERVIEW_ROLES}><Interviews /></Guard>} />
      <Route path="/recruitment/compliance" element={<Guard roles={RECRUITMENT_ROLES}><ComplianceQueue /></Guard>} />
      <Route path="/recruitment/outgoing-documents" element={<Guard roles={RECRUITMENT_ROLES}><OutgoingDocuments /></Guard>} />
      <Route path="/recruitment/offer-documents" element={<Guard roles={RECRUITMENT_ROLES}><OfferDocuments /></Guard>} />
      <Route path="/recruitment/training" element={<Guard roles={RECRUITMENT_ROLES}><Training /></Guard>} />

      <Route path="/staff" element={<Guard roles={STAFF_DIRECTORY_ROLES}><StaffDirectory /></Guard>} />
      <Route path="/staff/compliance" element={<Guard roles={COMPLIANCE_MATRIX_ROLES}><ComplianceMatrix /></Guard>} />
      <Route path="/staff/expiry" element={<Guard roles={COMPLIANCE_MATRIX_ROLES}><ExpiryDashboard /></Guard>} />
      <Route path="/staff/supervision" element={<Guard roles={SUPERVISION_ROLES}><Supervision /></Guard>} />
      <Route path="/staff/appraisals" element={<Guard roles={CQC_READINESS_ROLES}><Appraisals /></Guard>} />
      <Route path="/staff/:id" element={<P><StaffDetail /></P>} />

      <Route path="/clients" element={<Guard roles={CLIENT_DIRECTORY_ROLES}><ClientDirectory /></Guard>} />
      {/* Legacy plan routes → CQC workspace (must be before /clients/:id) */}
      <Route path="/clients/care-plans" element={<Navigate to="/cqc/plans" replace />} />
      <Route path="/clients/support-plans" element={<Navigate to="/cqc/plans" replace />} />
      <Route path="/clients/reviews" element={<Navigate to="/cqc/plan-reviews" replace />} />
      <Route path="/clients/plans/:id" element={<RedirectPlanEditor />} />
      <Route path="/clients/change-events" element={<Guard roles={CQC_READINESS_ROLES}><ChangeEvents /></Guard>} />
      <Route path="/clients/:id" element={<Guard roles={CLIENT_DIRECTORY_ROLES}><ClientDetail /></Guard>} />

      <Route path="/rota" element={<Guard roles={ROTA_PLANNER_ROLES}><WeekPlanner /></Guard>} />
      <Route path="/rota/reassignments" element={<Guard roles={ROTA_PLANNER_ROLES}><Reassignments /></Guard>} />
      <Route path="/rota/timesheets" element={<Guard roles={PAYROLL_VIEW_ROLES}><Timesheets /></Guard>} />
      <Route path="/me/timesheet" element={<Guard roles={TIMESHEET_ROLES}><Timesheets forceMine /></Guard>} />
      <Route path="/me" element={<Guard roles={ALL_ROLES}><MyRota /></Guard>} />

      <Route path="/crm/tickets" element={<Guard roles={CRM_ROLES}><Tickets /></Guard>} />
      <Route path="/crm/tickets/:id" element={<Guard roles={CRM_ROLES}><TicketDetail /></Guard>} />
      <Route path="/crm/contacts" element={<Guard roles={CRM_ROLES}><Contacts /></Guard>} />
      <Route path="/crm/contacts/:id" element={<Guard roles={CRM_ROLES}><ContactDetail /></Guard>} />
      <Route path="/crm/tasks" element={<Guard roles={ALL_ROLES}><Tasks /></Guard>} />
      <Route path="/crm/reports" element={<Guard roles={CRM_REPORT_ROLES}><CrmReports /></Guard>} />

      <Route path="/cqc" element={<Guard roles={CQC_READINESS_ROLES}><Readiness /></Guard>} />
      <Route path="/cqc/plans" element={<Guard roles={CQC_PLAN_ROLES}><CareSupportPlans /></Guard>} />
      <Route path="/cqc/plans/:id" element={<Guard roles={CQC_PLAN_ROLES}><PlanEditor /></Guard>} />
      <Route path="/cqc/plan-reviews" element={<Guard roles={CQC_PLAN_ROLES}><PlanReviews /></Guard>} />
      <Route path="/cqc/plan-reviews/:id" element={<Guard roles={CQC_PLAN_ROLES}><ReviewEditor /></Guard>} />
      <Route path="/cqc/incidents" element={<Guard roles={CQC_INCIDENT_ROLES}><Incidents /></Guard>} />
      <Route path="/cqc/inspection-pack" element={<Guard roles={OFFICE_ROLES}><InspectionPack /></Guard>} />

      <Route path="/users" element={<Guard roles={["super_admin"]}><UserManagement /></Guard>} />
      <Route path="/settings" element={<Guard roles={["super_admin"]}><Settings /></Guard>} />
      <Route path="/audit" element={<Guard roles={OFFICE_ROLES}><AuditLog /></Guard>} />

      {/* Website marketing admin — Registered Manager only (the API re-checks the real role) */}
      <Route path="/website" element={<Guard roles={["super_admin"]}><WebsiteOverview /></Guard>} />
      <Route path="/website/enquiries" element={<Guard roles={["super_admin"]}><WebsiteEnquiries /></Guard>} />
      <Route path="/website/reviews" element={<Guard roles={["super_admin"]}><WebsiteReviews /></Guard>} />
      <Route path="/website/applications" element={<Guard roles={["super_admin"]}><WebsiteApplications /></Guard>} />
      <Route path="/website/subscribers" element={<Guard roles={["super_admin"]}><WebsiteSubscribers /></Guard>} />
      <Route path="/website/newsletters" element={<Guard roles={["super_admin"]}><WebsiteNewsletters /></Guard>} />
      <Route path="/website/posts" element={<Guard roles={["super_admin"]}><WebsitePosts /></Guard>} />
      <Route path="/website/settings" element={<Guard roles={["super_admin"]}><WebsiteSiteSettings /></Guard>} />
      <Route path="/website/services" element={<Guard roles={["super_admin"]}><WebsiteCmsServices /></Guard>} />
      <Route path="/website/areas" element={<Guard roles={["super_admin"]}><WebsiteCmsAreas /></Guard>} />
      <Route path="/website/sections" element={<Guard roles={["super_admin"]}><WebsitePageSections /></Guard>} />
      <Route path="/website/brand" element={<Guard roles={["super_admin"]}><WebsiteBrandTheme /></Guard>} />
      <Route path="/website/media" element={<Guard roles={["super_admin"]}><WebsiteMediaLibrary /></Guard>} />
      <Route path="/website/branches" element={<Guard roles={["super_admin"]}><WebsiteBranches /></Guard>} />
      <Route path="/website/navigation" element={<Guard roles={["super_admin"]}><WebsiteNavigation /></Guard>} />
      <Route path="/website/certifications" element={<Guard roles={["super_admin"]}><WebsiteCertifications /></Guard>} />
      <Route path="/website/audit" element={<Guard roles={["super_admin"]}><WebsiteAudit /></Guard>} />
      <Route path="/website/ai" element={<Guard roles={["super_admin"]}><WebsiteAiAssistant /></Guard>} />
      <Route path="/website/ai/knowledge" element={<Guard roles={["super_admin"]}><WebsiteAiKnowledge /></Guard>} />
      <Route path="/website/ai/prompt" element={<Guard roles={["super_admin"]}><WebsiteAiPrompt /></Guard>} />
      <Route path="/website/ai/test" element={<Guard roles={["super_admin"]}><WebsiteAiTest /></Guard>} />

      <Route path="/home" element={<Navigate to="/" replace />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
