import { useEffect, useState } from "react";
import { trpc } from "@/providers/trpc";
import { PageHeader, Chip, Loading, ErrorState, EmptyState, fmtDateTime } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { Download, FileStack, Pencil, Plus, Search, Upload } from "lucide-react";
import { toast } from "sonner";

const TYPES = [
  { value: "all", label: "All types" },
  { value: "offer_letter", label: "Offer letters" },
  { value: "employment_contract", label: "Employment contracts" },
] as const;

type DocType = "offer_letter" | "employment_contract";

export default function OfferDocuments() {
  const utils = trpc.useUtils();
  const jobsQ = trpc.hr.jobs.useQuery();
  const [q, setQ] = useState("");
  const [docType, setDocType] = useState<string>("all");
  const [jobFilter, setJobFilter] = useState<string>("all");
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);

  const listQ = trpc.hr2.offerDocuments.useQuery({
    q: q.trim() || undefined,
    docType: docType === "all" ? undefined : docType as DocType,
    jobPostingId: jobFilter === "all" ? undefined : Number(jobFilter),
  });

  const download = trpc.hr2.offerDocumentUrl.useMutation({
    onSuccess: ({ url }) => window.open(url, "_blank", "noopener,noreferrer"),
    onError: (e) => toast.error(e.message),
  });

  const rows = listQ.data ?? [];
  const jobs = jobsQ.data ?? [];

  if (listQ.isLoading) return <Loading rows={6} />;
  if (listQ.error) return <ErrorState message={listQ.error.message} onRetry={() => listQ.refetch()} />;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Offer Documents"
        subtitle="Upload finished offer letters and employment contracts. Candidates receive the exact file you upload."
        actions={
          <Button size="sm" onClick={() => { setEditingId(null); setEditorOpen(true); }}>
            <Plus className="h-3.5 w-3.5 mr-1" /> Upload document
          </Button>
        }
      />

      <div className="uc-card grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-1 sm:col-span-2">
          <Label htmlFor="od-lib-q">Search</Label>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" aria-hidden />
            <Input id="od-lib-q" className="pl-8" placeholder="Name, notes, file…" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
        </div>
        <div className="space-y-1">
          <Label>Type</Label>
          <Select value={docType} onValueChange={setDocType}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              {TYPES.map((k) => <SelectItem key={k.value} value={k.value}>{k.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label>Role</Label>
          <Select value={jobFilter} onValueChange={setJobFilter}>
            <SelectTrigger><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All roles</SelectItem>
              {jobs.map((j) => <SelectItem key={j.id} value={String(j.id)}>{j.title}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      </div>

      {rows.length === 0 ? (
        <EmptyState
          icon={FileStack}
          title="No offer documents yet"
          hint="Upload Unique Care’s finished offer letter and contract templates here, then send them from a candidate’s card."
          action={<Button size="sm" onClick={() => { setEditingId(null); setEditorOpen(true); }}><Upload className="h-3.5 w-3.5 mr-1" /> Upload</Button>}
        />
      ) : (
        <div className="uc-card overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground" style={{ borderColor: "var(--line)" }}>
                <th className="px-4 py-2.5 font-medium">Name</th>
                <th className="px-4 py-2.5 font-medium">Type</th>
                <th className="px-4 py-2.5 font-medium">Linked roles</th>
                <th className="px-4 py-2.5 font-medium">Status</th>
                <th className="px-4 py-2.5 font-medium">Uploaded</th>
                <th className="px-4 py-2.5 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-b last:border-0" style={{ borderColor: "var(--line)" }}>
                  <td className="px-4 py-2.5">
                    <p className="font-medium text-[--brand-900]">{r.name}</p>
                    <p className="text-xs text-muted-foreground">{r.fileName}</p>
                  </td>
                  <td className="px-4 py-2.5">
                    <Chip value={r.docType} label={r.docType === "offer_letter" ? "Offer letter" : "Employment contract"} />
                  </td>
                  <td className="px-4 py-2.5 text-xs">{(r.jobTitles ?? []).join(", ") || "—"}</td>
                  <td className="px-4 py-2.5"><Chip value={r.status} /></td>
                  <td className="px-4 py-2.5 text-xs">
                    <div>{r.createdBy ?? "—"}</div>
                    <div className="text-muted-foreground">{fmtDateTime(r.createdAt)}</div>
                  </td>
                  <td className="px-4 py-2.5 text-right space-x-1">
                    <Button size="sm" variant="ghost" disabled={download.isPending} onClick={() => download.mutate({ id: Number(r.id) })}>
                      <Download className="h-3.5 w-3.5" />
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => { setEditingId(Number(r.id)); setEditorOpen(true); }}>
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <OfferDocEditor
        open={editorOpen}
        editingId={editingId}
        jobs={jobs.map((j) => ({ id: Number(j.id), title: j.title }))}
        initial={editingId != null ? rows.find((r) => Number(r.id) === editingId) : null}
        onClose={() => setEditorOpen(false)}
        onSaved={() => { setEditorOpen(false); utils.hr2.offerDocuments.invalidate(); }}
      />
    </div>
  );
}

function OfferDocEditor({ open, editingId, jobs, initial, onClose, onSaved }: {
  open: boolean;
  editingId: number | null;
  jobs: { id: number; title: string }[];
  initial: {
    name: string; docType: string; notes: string | null; allRoles: boolean;
    jobPostingIds?: number[]; status: string; fileName: string;
  } | null | undefined;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState("");
  const [docType, setDocType] = useState<DocType>("offer_letter");
  const [notes, setNotes] = useState("");
  const [allRoles, setAllRoles] = useState(true);
  const [jobIds, setJobIds] = useState<number[]>([]);
  const [status, setStatus] = useState<"active" | "inactive" | "archived">("active");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);

  const uploadUrl = trpc.hr2.offerDocumentUploadUrl.useMutation();
  const create = trpc.hr2.createOfferDocument.useMutation();
  const update = trpc.hr2.updateOfferDocument.useMutation();

  useEffect(() => {
    if (!open) return;
    setName(initial?.name ?? "");
    setDocType((initial?.docType as DocType) ?? "offer_letter");
    setNotes(initial?.notes ?? "");
    setAllRoles(initial?.allRoles ?? true);
    setJobIds(initial?.jobPostingIds ?? []);
    setStatus((initial?.status as "active" | "inactive" | "archived") ?? "active");
    setFile(null);
  }, [open, initial]);

  async function save() {
    if (!name.trim()) { toast.error("Enter a document name"); return; }
    if (!editingId && !file) { toast.error("Choose a PDF or Word file"); return; }
    if (!allRoles && jobIds.length === 0) { toast.error("Select at least one role, or All roles"); return; }
    setBusy(true);
    try {
      let fileKey: string | undefined;
      let fileName: string | undefined;
      if (file) {
        if (!/\.(pdf|docx?)$/i.test(file.name)) throw new Error("Upload a PDF or Word document (.pdf, .docx).");
        if (file.size > 15 * 1024 * 1024) throw new Error("File must be 15 MB or smaller.");
        const target = await uploadUrl.mutateAsync({ fileName: file.name });
        const put = await fetch(target.uploadUrl, { method: "PUT", body: file, headers: { "Content-Type": file.type || "application/octet-stream" } });
        if (!put.ok) throw new Error("Upload failed. Please try again.");
        fileKey = target.key;
        fileName = file.name;
      }
      if (editingId) {
        await update.mutateAsync({
          id: editingId,
          name: name.trim(),
          notes: notes.trim() || null,
          allRoles,
          jobPostingIds: jobIds,
          status,
          fileKey,
          fileName,
        });
        toast.success("Document updated");
      } else {
        await create.mutateAsync({
          name: name.trim(),
          docType,
          fileKey: fileKey!,
          fileName: fileName!,
          notes: notes.trim() || undefined,
          allRoles,
          jobPostingIds: jobIds,
          status: status === "archived" ? "inactive" : status,
        });
        toast.success("Document uploaded");
      }
      onSaved();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save document");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{editingId ? "Edit offer document" : "Upload offer document"}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label>Name</Label>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Care Assistant – Offer Letter" />
          </div>
          {!editingId && (
            <div className="space-y-1">
              <Label>Type</Label>
              <Select value={docType} onValueChange={(v) => setDocType(v as DocType)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="offer_letter">Offer letter</SelectItem>
                  <SelectItem value="employment_contract">Employment contract</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1">
            <Label>File {editingId ? "(optional replace)" : ""}</Label>
            <Input type="file" accept=".pdf,.doc,.docx,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
            {initial?.fileName && !file && <p className="text-xs text-muted-foreground">Current: {initial.fileName}</p>}
          </div>
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={allRoles} onCheckedChange={(v) => setAllRoles(v === true)} />
              All roles
            </label>
            {!allRoles && (
              <div className="max-h-40 overflow-y-auto space-y-1 rounded-lg border p-2" style={{ borderColor: "var(--line)" }}>
                {jobs.map((j) => (
                  <label key={j.id} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={jobIds.includes(j.id)}
                      onCheckedChange={(v) => setJobIds((prev) => v === true ? [...prev, j.id] : prev.filter((id) => id !== j.id))}
                    />
                    {j.title}
                  </label>
                ))}
              </div>
            )}
          </div>
          <div className="space-y-1">
            <Label>Notes (optional)</Label>
            <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
          </div>
          <div className="space-y-1">
            <Label>Status</Label>
            <Select value={status} onValueChange={(v) => setStatus(v as typeof status)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="active">Active</SelectItem>
                <SelectItem value="inactive">Inactive</SelectItem>
                {editingId && <SelectItem value="archived">Archived</SelectItem>}
              </SelectContent>
            </Select>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button onClick={() => void save()} disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
