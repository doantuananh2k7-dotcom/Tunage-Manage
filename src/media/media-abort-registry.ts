/* ============================================================================
 * Zero-dependency Media Runtime Abort & ObjectURL Cleanup Registry
 * Decouples DB/Auth/Backup layers from MediaUploadEngine & MediaUrlCache so
 * parent deletion, Undo, Vault Restore, and Atomic Account Purge can abort
 * in-flight XMLHttpRequests and revoke ObjectURLs without circular imports.
 * ========================================================================== */

const activeXhrByAttachmentId = new Map<string, XMLHttpRequest>();
const localUrlRevokers = new Set<(attachmentId: string) => void>();
const fullCachePurgers = new Set<() => void>();

export function registerActiveMediaXhr(
  attachmentId: string,
  xhr: XMLHttpRequest,
): void {
  const existing = activeXhrByAttachmentId.get(attachmentId);
  if (existing && existing !== xhr) {
    try {
      existing.abort();
    } catch {
      // Ignore already-aborted XHR
    }
  }
  activeXhrByAttachmentId.set(attachmentId, xhr);
}

export function unregisterActiveMediaXhr(
  attachmentId: string,
  xhr: XMLHttpRequest,
): void {
  if (activeXhrByAttachmentId.get(attachmentId) === xhr) {
    activeXhrByAttachmentId.delete(attachmentId);
  }
}

export function abortActiveMediaUpload(attachmentId: string): boolean {
  const xhr = activeXhrByAttachmentId.get(attachmentId);
  if (!xhr) return false;
  activeXhrByAttachmentId.delete(attachmentId);
  try {
    xhr.abort();
  } catch {
    // Ignore abort errors on already-closed XHR
  }
  return true;
}

export function abortAllActiveMediaUploads(): number {
  let count = 0;
  for (const [attachmentId, xhr] of activeXhrByAttachmentId.entries()) {
    activeXhrByAttachmentId.delete(attachmentId);
    try {
      xhr.abort();
      count += 1;
    } catch {
      // Ignore abort errors
    }
  }
  return count;
}

export function registerMediaLocalUrlRevoker(
  revoker: (attachmentId: string) => void,
): () => void {
  localUrlRevokers.add(revoker);
  return () => {
    localUrlRevokers.delete(revoker);
  };
}

export function notifyRevokeMediaLocalUrl(attachmentId: string): void {
  for (const revoker of localUrlRevokers) {
    try {
      revoker(attachmentId);
    } catch {
      // Non-critical cleanup failure
    }
  }
}

export function registerMediaFullCachePurger(purger: () => void): () => void {
  fullCachePurgers.add(purger);
  return () => {
    fullCachePurgers.delete(purger);
  };
}

export function purgeAllMediaRuntimeCaches(): void {
  abortAllActiveMediaUploads();
  for (const purger of fullCachePurgers) {
    try {
      purger();
    } catch {
      // Non-critical cleanup failure
    }
  }
}
