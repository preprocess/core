import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { AgentSummary } from "@preprocess/core";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { client } from "@/app/session";

export function StartCaseDialog({ open, onOpenChange, agents }: { open: boolean; onOpenChange: (open: boolean) => void; agents: AgentSummary[] }) {
  const navigate = useNavigate();
  const [agentName, setAgentName] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const agent = agents.find((a) => a.name === agentName) ?? agents[0];

  const start = async () => {
    if (!agent) return;
    setBusy(true);
    setError("");
    try {
      const metadata: Record<string, unknown> = {};
      for (const f of agent.metadata) {
        const raw = values[f.name] ?? "";
        if (raw === "" && f.optional) continue;
        metadata[f.name] = f.kind === "number" ? Number(raw) : f.kind === "boolean" ? raw === "true" : ["structured", "list", "group"].includes(f.kind) ? JSON.parse(raw) : raw;
      }
      const encoded = await Promise.all(
        files.map(async (f) => {
          let s = "";
          for (const b of new Uint8Array(await f.arrayBuffer())) s += String.fromCharCode(b);
          return { name: f.name, base64: btoa(s) };
        }),
      );
      const { id } = await client.startCase({ agent: agent.name, metadata, files: encoded });
      onOpenChange(false);
      setValues({});
      setFiles([]);
      void navigate({ to: "/cases/$id", params: { id } });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm">
        <DialogTitle>New case</DialogTitle>
        <div className="flex flex-col gap-4 py-2">
          <label className="flex flex-col gap-1.5">
            <span className="text-[length:var(--fs-caption,12px)] text-muted-foreground">Agent</span>
            <Select value={agent?.name ?? ""} onValueChange={setAgentName}>
              <SelectTrigger />
              <SelectContent>
                {agents.map((a, i) => (
                  <SelectItem key={a.name} index={i} value={a.name}>
                    {a.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          {agent?.metadata.map((f) => (
            <label key={f.name} className="flex flex-col gap-1.5">
              <span className="text-[length:var(--fs-caption,12px)] text-muted-foreground">
                {f.description ?? f.name}
                {f.optional ? " (optional)" : ""}
              </span>
              <Input value={values[f.name] ?? ""} placeholder={f.name} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })} />
            </label>
          ))}
          <label className="flex flex-col gap-1.5">
            <span className="text-[length:var(--fs-caption,12px)] text-muted-foreground">Files</span>
            <input type="file" multiple className="text-[length:var(--fs-caption,12px)]" onChange={(e) => setFiles([...(e.target.files ?? [])])} />
          </label>
          {error && <p className="text-[length:var(--fs-caption,12px)] text-red-500">{error}</p>}
        </div>
        <DialogFooter>
          <Button variant="tertiary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={busy || !agent} onClick={() => void start()}>
            {busy ? "Starting…" : "Start"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
