import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import { useApp } from "../store";
import { Button, Modal } from "../ui/kit";
import { DownloadButton, message, SendFile } from "../companyData/CompanyData";
import { ownCompany, type Info } from "../companyData/source";
import { UploadView } from "../companyData/UploadView";

/**
 * Loading one master from a spreadsheet (issue #41): its sheet of the company workbook, or the person's own list. The
 * whole company at once is under Company data; both check, load and keep a history the same way.
 */
export function ImportDialog({ master, label, onClose }: { master: string; label: string; onClose: () => void }) {
  const { refreshReference } = useApp();
  const client = useQueryClient();
  const [upload, setUpload] = useState<string | null>(null);
  const info = useQuery({ queryKey: ["company-data", "own"], queryFn: () => ownCompany.get<Info>("") });
  // Fields a spreadsheet can't hold (files, #97): named here so nobody wonders where they went.
  const about = useQuery({ queryKey: ["import-info", master], queryFn: () => api<{ leftOut?: { label: string }[] }>(`/meta/import/${master}`), staleTime: 60_000 });
  const leftOut = (about.data?.leftOut ?? []).map((f) => f.label);
  const loaded = () => { void client.invalidateQueries({ queryKey: ["records", master] }); refreshReference(); };
  const name = label.toLowerCase();
  return (
    <Modal open title={`Import ${name}`} onClose={onClose} width={960}
      footer={<><span className="spacer" />{upload && <Button tone="quiet" onClick={() => setUpload(null)}>Back</Button>}<Button onClick={onClose}>Close</Button></>}>
      {upload ? <UploadView source={ownCompany} id={upload} kinds={info.data?.kinds ?? []} compact onSent={(u) => setUpload(u.id)} onLoaded={loaded} /> : (
        <div className="cd">
          <ol className="import-steps">
            <li>
              <span>Download the sheet and fill in one row for each record. It has an example, a line on what to write in each column, and lists to choose from. You can also use a list you already have.</span>
              <span className="cd-actions">
                <DownloadButton source={ownCompany} path={`/workbook?masters=${master}`} fallback={`${master}.xlsx`} size="sm">Empty sheet</DownloadButton>
                <DownloadButton source={ownCompany} path={`/workbook?masters=${master}&filled=true`} fallback={`${master}.xlsx`} size="sm">With today's {name}</DownloadButton>
              </span>
            </li>
            <li>
              <span>Send it back. Every row is checked first; nothing is saved until you load it.</span>
              <SendFile source={ownCompany} master={master} label="Choose the file" onSent={(u) => setUpload(u.id)} />
            </li>
          </ol>
          {info.error && <p className="file-problem">{message(info.error)}</p>}
          {leftOut.length > 0 && (
            <p className="drawer-note">
              {leftOut.length === 1 ? `${leftOut[0]} holds a file, so it isn't in the import. Add it` : `${leftOut.slice(0, -1).join(", ")} and ${leftOut.at(-1)} hold files, so they aren't in the import. Add them`} on each record after loading.
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}
