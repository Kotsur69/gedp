// Hands a file returned by a Server Action (base64 in the action response) to the browser as a
// download. Shared by the HR data export (HR-08) and the per-employee GDPR export (SEC-04).

export function saveFile(fileName: string, mimeType: string, base64: string): void {
  const binary = atob(base64);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.hidden = true;
  // Attached, and revoked a tick later: some browsers cancel a download whose URL is revoked at once.
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
