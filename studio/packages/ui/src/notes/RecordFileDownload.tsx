import type { NoteRecordFile } from "@amo-studio/protocol";
import type { HostLink } from "../host/client.js";

export function recordFileUrl(link: HostLink, file: NoteRecordFile, folder: string, download = false): string {
  const query = new URLSearchParams({ folder });
  if (download) query.set("token", link.token);
  return `${link.url}/api/notes/files/${encodeURIComponent(file.id)}?${query}`;
}

export function RecordFileDownload({ link, file, folder }: { link: HostLink; file: NoteRecordFile; folder: string }) {
  return <a className="btn-ghost small record-file-download" download={file.name} aria-label={`下载 ${file.name}`}
    href={recordFileUrl(link, file, folder, true)}>下载</a>;
}
