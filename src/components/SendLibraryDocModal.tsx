import { useEffect, useState } from "react";
import { trpc } from "@/providers/trpc";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { toast } from "sonner";

type DocType = "offer_letter" | "employment_contract";

export function SendLibraryDocModal({
  open, onClose, applicationId, docType, forceResend = false, onSent,
}: {
  open: boolean;
  onClose: () => void;
  applicationId: number;
  docType: DocType;
  forceResend?: boolean;
  onSent: () => void;
}) {
  const docsQ = trpc.hr2.libraryDocsForSend.useQuery(
    { applicationId, docType },
    { enabled: open },
  );
  const preview = trpc.hr2.offerDocumentUrl.useMutation({
    onSuccess: ({ url }) => window.open(url, "_blank", "noopener,noreferrer"),
    onError: (e) => toast.error(e.message),
  });
  const send = trpc.hr2.sendLibraryDocument.useMutation({
    onSuccess: () => {
      toast.success(docType === "offer_letter" ? "Offer letter sent" : "Employment contract sent");
      onSent();
      onClose();
    },
    onError: (e) => toast.error(e.message),
  });

  const [showAll, setShowAll] = useState(false);
  const [documentId, setDocumentId] = useState<string>("");
  const [message, setMessage] = useState("");

  const matched = docsQ.data?.matched ?? [];
  const others = docsQ.data?.others ?? [];
  const options = showAll ? [...matched, ...others] : matched.length ? matched : others;

  useEffect(() => {
    if (!open) return;
    setShowAll(false);
    setMessage("");
    const preferred = (docsQ.data?.matched?.length === 1 ? docsQ.data.matched[0] : null)
      ?? (docsQ.data?.matched?.[0] ?? null);
    setDocumentId(preferred ? String(preferred.id) : "");
  }, [open, docsQ.data]);

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {docType === "offer_letter" ? "Send offer letter" : "Send employment contract"}
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label>Document</Label>
            <Select value={documentId} onValueChange={setDocumentId}>
              <SelectTrigger><SelectValue placeholder={docsQ.isLoading ? "Loading…" : "Select a document"} /></SelectTrigger>
              <SelectContent>
                {options.map((d) => (
                  <SelectItem key={d.id} value={String(d.id)}>
                    {d.name}{matched.some((m) => Number(m.id) === Number(d.id)) ? " · matches role" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
              <Checkbox checked={showAll} onCheckedChange={(v) => setShowAll(v === true)} />
              Show all {docType === "offer_letter" ? "offer letters" : "contracts"}
            </label>
          </div>
          <div className="space-y-1">
            <Label>Optional message</Label>
            <Textarea value={message} onChange={(e) => setMessage(e.target.value)} rows={3} placeholder="Included in the candidate email" />
          </div>
          {documentId && (
            <Button type="button" size="sm" variant="outline" disabled={preview.isPending}
              onClick={() => preview.mutate({ id: Number(documentId) })}>
              Preview exact document
            </Button>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Cancel</Button>
          <Button
            disabled={!documentId || send.isPending}
            onClick={() => send.mutate({
              applicationId,
              documentId: Number(documentId),
              message: message.trim() || undefined,
              forceResend,
            })}
          >
            {send.isPending ? "Sending…" : "Approve and Send"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
