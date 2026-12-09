import { useMemo, useState } from "react";
import { Link } from "react-router";
import { trpc } from "@/providers/trpc";
import { PageHeader, Chip, Loading, ErrorState, EmptyState, fmtDate, fmtDateTime } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CalendarClock, Download, FileOutput, Search } from "lucide-react";
import { toast } from "sonner";

const KINDS = [
  { value: "all", label: "All types" },
  { value: "offer_letter", label: "Offer letters" },
  { value: "training_certificate", label: "Training certificates" },
  { value: "training_outcome", label: "Training outcome letters" },
] as const;

type OutgoingRow = {
  id: number | bigint;
  title: string;
  fileName: string;
  kind: string;
  kindLabel: string;
  candidateName: string | null;
  applicationId: number | bigint | null;
  issuedAt: string;
  issuedBy: string | null;
  expiresAt?: string | null;
};

export default function OutgoingDocuments() {
  const meQ = trpc.core.me.useQuery();
  const utils = trpc.useUtils();
  const [q, setQ] = useState("");
  const [kind, setKind] = useState<string>("all");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [editRow, setEditRow] = useState<OutgoingRow | null>(null);
  const [expiry, setExpiry] = useState("");

  const isRm = (meQ.data?.homeRole ?? meQ.data?.role) === "super_admin";

  const listQ = trpc.hr2.outgoingDocuments.useQuery({
    q: q.trim() || undefined,
    kind: kind === "all" ? undefined : kind as "offer_letter" | "training_certificate" | "training_outcome",
    from: from || undefined,
    to: to || undefined,
  });

  const download = trpc.hr2.outgoingDocumentUrl.useMutation({
    onSuccess: ({ url }) => window.open(url, "_blank", "noopener,noreferrer"),
    onError: (e) => toast.error(e.message),
  });

  const updateExpiry = trpc.hr2.updateOutgoingDocumentExpiry.useMutation({
    onSuccess: () => {
      toast.success("Expiry date updated");
      setEditRow(null);
      void utils.hr2.outgoingDocuments.invalidate();
    },
    onError: (e) => toast.error(e.message),
  });

  const rows = (listQ.data ?? []) as OutgoingRow[];
  const counts = useMemo(() => {
    const all = listQ.data ?? [];
    return {
      offer: all.filter((r) => r.kind === "offer_letter").length,
      cert: all.filter((r) => r.kind === "training_certificate").length,
      outcome: all.filter((r) => r.kind === "training_outcome").length,
    };
  }, [listQ.data]);

  const openEdit = (r: OutgoingRow) => {
    setEditRow(r);
    setExpiry(r.expiresAt ? String(r.expiresAt).slice(0, 10) : "");
  };

  if (listQ.isLoading || meQ.isLoading) return <Loading rows={6} />;
  if (listQ.error) {
    return <ErrorState message={listQ.error.message} onRetry={() => listQ.refetch()} />;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Outgoing documents"
        subtitle="Offer letters, certificates and outcome letters we issued — separate from candidate uploads"
      />

      <div className="flex flex-wrap gap-3 text-sm">
        <span className="rounded-lg border bg-white px-3 py-1.5" style={{ borderColor: "var(--line)" }}>
          {rows.length} shown
        </span>
        <span className="text-muted-foreground self-center">
          {counts.offer} offers · {counts.cert} certificates · {counts.outcome} outcomes
        </span>
      </div>

      <div className="uc-card grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="od-q">Search</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden />
            <Input id="od-q" className="pl-8" placeholder="Name, title, file…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        </div>
        <div className="space-y-1">
          <Label>Type</Label>
          <Select value={kind} onValueChange={setKind}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              {KINDS.map((k) => <SelectItem key={k.value} value={k.value}>{k.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="space-y-1">
            <Label htmlFor="od-from">From</Label>
            <Input id="od-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="od-to">To</Label>
            <Input id="od-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>
      </div>

      {rows.length === 0 ? (
        <EmptyState
          icon={FileOutput}
          title="No outgoing documents yet"
          hint="Offer letters and training certificates appear here when they are issued to candidates."
        />
      ) : (
        <div className="uc-card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground" style={{ borderColor: "var(--line)" }}>
                <th className="px-4 py-2.5 font-medium">Document</th>
                <th className="px-4 py-2.5 font-medium">Type</th>
                <th className="px-4 py-2.5 font-medium">Candidate</th>
                <th className="px-4 py-2.5 font-medium">Issued</th>
                <th className="px-4 py-2.5 font-medium">Expires</th>
                <th className="px-4 py-2.5 font-medium">By</th>
                <th className="px-4 py-2.5 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-b last:border-0" style={{ borderColor: "var(--line)" }}>
                  <td className="px-4 py-2.5">
                    <p className="font-medium text-[--brand-900]">{r.title}</p>
                    <p className="text-[11px] text-muted-foreground truncate max-w-xs">{r.fileName}</p>
                  </td>
                  <td className="px-4 py-2.5">
                    <Chip
                      value={r.kind === "offer_letter" ? "offer_sent" : r.kind === "training_certificate" ? "available" : "rejected"}
                      label={r.kindLabel}
                    />
                  </td>
                  <td className="px-4 py-2.5">
                    {r.applicationId && r.candidateName ? (
                      <Link to={`/recruitment/pipeline/${r.applicationId}`} className="font-medium text-[--brand-700] hover:underline">
                        {r.candidateName}
                      </Link>
                    ) : (r.candidateName ?? "—")}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted-foreground">{fmtDateTime(r.issuedAt)}</td>
                  <td className="px-4 py-2.5 text-xs text-muted-foreground">
                    {r.expiresAt ? fmtDate(r.expiresAt) : "—"}
                  </td>
                  <td className="px-4 py-2.5 text-xs text-muted-foreground">{r.issuedBy ?? "—"}</td>
                  <td className="px-4 py-2.5 text-right">
                    <div className="inline-flex flex-wrap justify-end gap-1.5">
                      {isRm && (
                        <Button size="sm" variant="outline" className="h-7" onClick={() => openEdit(r)}>
                          <CalendarClock className="h-3.5 w-3.5 mr-1" /> Expiry
                        </Button>
                      )}
                      <Button size="sm" variant="outline" className="h-7" disabled={download.isPending}
                        onClick={() => download.mutate({ id: Number(r.id) })}>
                        <Download className="h-3.5 w-3.5 mr-1" /> Download
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={!!editRow} onOpenChange={(o) => { if (!o) setEditRow(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Update expiry date</DialogTitle>
          </DialogHeader>
          {editRow && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">{editRow.title}</p>
              <div>
                <Label>Current expiry</Label>
                <p className="mt-1 text-sm font-medium">
                  {editRow.expiresAt ? fmtDate(editRow.expiresAt) : "Not set"}
                </p>
              </div>
              <div>
                <Label htmlFor="od-expiry">New expiry date</Label>
                <Input
                  id="od-expiry"
                  type="date"
                  value={expiry}
                  onChange={(e) => setExpiry(e.target.value)}
                />
                <p className="mt-1 text-[11px] text-muted-foreground">Clear the date and save to remove the expiry.</p>
              </div>
            </div>
          )}
          <DialogFooter className="gap-2 sm:justify-between">
            <Button
              type="button"
              variant="outline"
              disabled={!editRow || updateExpiry.isPending}
              onClick={() => {
                if (!editRow) return;
                updateExpiry.mutate({ id: Number(editRow.id), expiresAt: null });
              }}
            >
              Clear expiry
            </Button>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => setEditRow(null)}>Cancel</Button>
              <Button
                type="button"
                disabled={!editRow || !expiry || updateExpiry.isPending}
                onClick={() => {
                  if (!editRow || !expiry) return;
                  updateExpiry.mutate({ id: Number(editRow.id), expiresAt: expiry });
                }}
              >
                {updateExpiry.isPending ? "Saving…" : "Save date"}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
