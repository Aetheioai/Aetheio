// Revoking synchronously after click() aborts the download in some browsers.
function downloadBlobUrl(url: string, filename: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.rel = 'noopener';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadBlob(blob: Blob, filename: string) {
  downloadBlobUrl(URL.createObjectURL(blob), filename);
}
