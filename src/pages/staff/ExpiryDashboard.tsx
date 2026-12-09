import { useMemo, useState } from "react";
import { Link } from "react-router";
import { trpc } from "@/providers/trpc";
import { PageHeader, Loading, ErrorState, RagDot, StatCard, fmtDate } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ShieldAlert, Clock, CheckCircle2, RefreshCw, CalendarPlus } from "lucide-react";
import { toast } from "sonner";

type ExtendTarget = {
  subjectType: "compliance" | "training" | "plan_review";
  subjectId: number;
  label: string;
  staffName: string | null;
  clientName: string | null;
  currentExpiresAt: string;
};

function defaultExtendDate(current: string): string {
  const base = /^\d{4}-\d{2}-\d{2}/.test(current) ? current.slice(0, 10) : new Date().toISOString().slice(0, 10);
  const d = new Date(`${base}T12:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

export default function ExpiryDashboard() {
  const meQ = trpc.core.me.useQuery();
  const actingRole = (meQ.data?.homeRole ?? meQ.data?.role) as string | undefined;
  const canExtend = actingRole === "super_admin" || actingRole === "admin";

  const [staffId, setStaffId] = useState<string>("all");
  const [documentType, setDocumentType] = useState<string>("all");
  const [rag, setRag] = useState<string>("all");
  const [maxDays, setMaxDays] = useState<string>("all");
  const [extendTarget, setExtendTarget] = useState<ExtendTarget | null>(null);
  const [newExpiry, setNewExpiry] = useState("");
  const [reason, setReason] = useState("");

  const filters = useMemo(() => ({
    staffId: staffId === "all" ? undefined : Number(staffId),
    documentType: documentType === "all" ? undefined : documentType,
    rag: rag === "all" ? undefined : rag as "green" | "amber" | "red",
    maxDaysToExpiry: maxDays === "all" ? undefined : Number(maxDays),
  }), [staffId, documentType, rag, maxDays]);

  const q = trpc.hr2.expiryDashboard.useQuery(filters);
  const staffQ = trpc.core.staffList.useQuery();
  const utils = trpc.useUtils();
  const run = trpc.hr2.runExpiryReminders.useMutation({
    onSuccess: (r) => {
      toast.success(
        `Reminders sent — docs ${r.complianceReminders}, training ${r.trainingReminders}, plans ${r.planReminders}`,
      );
      utils.hr2.expiryDashboard.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });
  const extend = trpc.hr2.extendDocumentExpiry.useMutation({
    onSuccess: () => {
      toast.success("Expiry date extended");
      setExtendTarget(null);
      setReason("");
      utils.hr2.expiryDashboard.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });

  function openExtend(row: {
    subjectType: "compliance" | "training" | "plan_review";
    subjectId: number;
    label: string;
    staffName: string | null;
    clientName: string | null;
    expiresAt: string;
    status: string;
  }) {
    if (row.subjectId <= 0 || row.status === "missing") {
      toast.error("Add or renew this document first — there is no record to extend yet.");
      return;
    }
    setExtendTarget({
      subjectType: row.subjectType,
      subjectId: row.subjectId,
      label: row.label,
      staffName: row.staffName,
      clientName: row.clientName,
      currentExpiresAt: row.expiresAt,
    });
    setNewExpiry(defaultExtendDate(row.expiresAt));
    setReason("");
  }

  if (q.isLoading) return <Loading rows={8} />;
  if (q.error) return <ErrorState message={q.error.message} onRetry={() => q.refetch()} />;
  const d = q.data!;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Document expiry tracker"
        subtitle="Traffic-light board for staff documents, training and care/support plan reviews"
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={run.isPending}
            onClick={() => run.mutate()}
          >
            <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${run.isPending ? "animate-spin" : ""}`} />
            Run reminders now
          </Button>
        }
      />

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatCard label="Valid" value={d.counts.green} icon={CheckCircle2} tone="good" />
        <StatCard label="Expiring soon" value={d.counts.amber} icon={Clock} tone="warn" />
        <StatCard label="Expired / missing" value={d.counts.red} icon={ShieldAlert} tone="bad" />
        <StatCard label="Showing" value={d.counts.total} icon={Clock} tone="default" />
      </div>

      <div className="uc-card p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div>
          <Label>Staff member</Label>
          <Select value={staffId} onValueChange={setStaffId}>
            <SelectTrigger><SelectValue placeholder="All staff" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All staff</SelectItem>
              {(staffQ.data ?? []).map((s) => (
                <SelectItem key={s.id} value={String(s.id)}>{s.fullName}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label>Document type</Label>
          <Select value={documentType} onValueChange={setDocumentType}>
            <SelectTrigger><SelectValue placeholder="All types" /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All types</SelectItem>
              {d.documentTypes.map((t) => (
                <SelectItem key={t.key} value={t.key}>{t.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label>Status</Label>
          <Select value={rag} onValueChange={setRag}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All</SelectItem>
              <SelectItem value="green">Valid</SelectItem>
              <SelectItem value="amber">Expiring soon</SelectItem>
              <SelectItem value="red">Expired / missing</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label>Days to expiry</Label>
          <Select value={maxDays} onValueChange={setMaxDays}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Any</SelectItem>
              <SelectItem value="60">Within 60 days</SelectItem>
              <SelectItem value="30">Within 30 days</SelectItem>
              <SelectItem value="7">Within 7 days</SelectItem>
              <SelectItem value="0">Expired only</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="uc-card overflow-x-auto">
        <table className="w-full text-sm border-collapse">
          <thead>
            <tr className="border-b text-left text-xs text-muted-foreground" style={{ borderColor: "var(--line)" }}>
              <th className="px-3 py-2.5 font-medium">Status</th>
              <th className="px-3 py-2.5 font-medium">Document</th>
              <th className="px-3 py-2.5 font-medium">Person / client</th>
              <th className="px-3 py-2.5 font-medium">Expiry / due</th>
              <th className="px-3 py-2.5 font-medium">Days</th>
              <th className="px-3 py-2.5 font-medium">Record</th>
            </tr>
          </thead>
          <tbody>
            {d.items.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-8 text-center text-muted-foreground">
                  No documents match these filters.
                </td>
              </tr>
            )}
            {d.items.map((row) => (
              <tr key={row.id} className="border-b last:border-0 hover:bg-[--brand-50]/60" style={{ borderColor: "var(--line)" }}>
                <td className="px-3 py-2"><RagDot rag={row.rag} /></td>
                <td className="px-3 py-2">
                  <div className="font-medium">{row.label}</div>
                  <div className="text-[11px] text-muted-foreground capitalize">{row.status.replaceAll("_", " ")}</div>
                </td>
                <td className="px-3 py-2">
                  {row.staffId != null ? (
                    <Link to={`/staff/${row.staffId}`} className="text-[--brand-700] hover:underline">
                      {row.staffName}
                    </Link>
                  ) : row.clientId != null ? (
                    <Link to={`/clients/${row.clientId}`} className="text-[--brand-700] hover:underline">
                      {row.clientName}
                    </Link>
                  ) : "—"}
                </td>
                <td className="px-3 py-2 whitespace-nowrap">{fmtDate(row.expiresAt)}</td>
                <td className="px-3 py-2 whitespace-nowrap">
                  {row.daysToExpiry <= -999 ? "—"
                    : row.daysToExpiry < 0 ? `${Math.abs(row.daysToExpiry)}d overdue`
                      : `${row.daysToExpiry}d`}
                </td>
                <td className="px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {row.subjectType === "plan_review" ? (
                      <Link to="/cqc/plan-reviews" className="text-xs text-[--brand-700] hover:underline">Reviews</Link>
                    ) : row.staffId != null ? (
                      <Link to={`/staff/${row.staffId}`} className="text-xs text-[--brand-700] hover:underline">Renew</Link>
                    ) : null}
                    {canExtend && row.subjectId > 0 && row.status !== "missing" && (
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 text-xs font-medium text-[--brand-700] hover:underline"
                        onClick={() => openExtend(row)}
                      >
                        <CalendarPlus className="h-3 w-3" aria-hidden />
                        Extend
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5"><RagDot rag="green" /> Valid (&gt;30 days)</span>
        <span className="flex items-center gap-1.5"><RagDot rag="amber" /> Expiring within 30 days</span>
        <span className="flex items-center gap-1.5"><RagDot rag="red" /> Expired or missing</span>
        <Link to="/staff/compliance" className="text-[--brand-700] hover:underline ml-auto">Open compliance matrix</Link>
      </div>

      <Dialog open={!!extendTarget} onOpenChange={(o) => { if (!o) setExtendTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Extend expiry date</DialogTitle>
          </DialogHeader>
          {extendTarget && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">
                {extendTarget.label}
                {(extendTarget.staffName || extendTarget.clientName)
                  ? ` · ${extendTarget.staffName ?? extendTarget.clientName}`
                  : ""}
              </p>
              <div>
                <Label>Current date</Label>
                <p className="text-sm font-medium mt-1">{fmtDate(extendTarget.currentExpiresAt)}</p>
              </div>
              <div>
                <Label htmlFor="ext-date">New expiry / due date</Label>
                <Input
                  id="ext-date"
                  type="date"
                  value={newExpiry}
                  min={extendTarget.currentExpiresAt.slice(0, 10)}
                  onChange={(e) => setNewExpiry(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="ext-reason">Reason (optional)</Label>
                <Textarea
                  id="ext-reason"
                  rows={2}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. Certificate renewed — waiting for upload"
                />
              </div>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setExtendTarget(null)}>Cancel</Button>
            <Button
              type="button"
              disabled={!extendTarget || !newExpiry || extend.isPending}
              onClick={() => {
                if (!extendTarget) return;
                extend.mutate({
                  subjectType: extendTarget.subjectType,
                  subjectId: extendTarget.subjectId,
                  expiresAt: newExpiry,
                  reason: reason.trim() || undefined,
                });
              }}
            >
              {extend.isPending ? "Saving…" : "Save new date"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
