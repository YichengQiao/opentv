// Error.message is often non-enumerable. A serialized Node error can
// therefore have only a code, either on the error or on its cause.
export function isTransferCode(value: unknown) {
  if (typeof value !== 'string') return false;
  const code = value.trim();
  return /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|ABORT_ERR|ERR_CANCELED)$/i.test(code)
    || /^(?:UND_ERR_[A-Z0-9_]+|ERR_STREAM_PREMATURE_CLOSE|ERR_HTTP_CONTENT_LENGTH_MISMATCH)$/i.test(code);
}

// A workflow can export its own code as metadata. For filesystem errors,
// look for the operation or path that Node serializes alongside the code.
const fileErrorCodes = new Set([
  'ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'EIO', 'EBADF', 'ENOSPC', 'EROFS', 'ELOOP',
  'EMFILE', 'ENFILE', 'ENAMETOOLONG', 'EBUSY', 'EINVAL', 'EFBIG', 'EDQUOT', 'ECANCELED', 'ESTALE',
]);

export function isSerializedTransferFailure(error: { name?: unknown; code?: unknown; syscall?: unknown; path?: unknown } | null | undefined) {
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.name === 'CanceledError') return true;
  if (isTransferCode(error?.code)) return true;
  if (typeof error?.code !== 'string' || !fileErrorCodes.has(error.code)) return false;
  return typeof error.path === 'string' || typeof error.syscall === 'string';
}

// HTTP clients can include a URL in the diagnostic. Check the structured
// prefix before splitting on colons, then match short transport errors in full.
export function isTransferFailure(line: string) {
  const message = line.replace(/^(?:typeerror|fetcherror|error|httpstatuserror|clientresponseerror):\s*/i, '');
  // Node can serialize just the DOMException message, with no name or code.
  // Match the complete line so a prompt can still quote it in a sentence.
  const reason = message.replace(/^(?:AbortError|TimeoutError)(?: \[ABORT_ERR\])?:\s*/i, '');
  if (/^(?:this|the) (?:read |write )?operation (?:was aborted(?: due to timeout)?|was cancell?ed|timed out)$/i.test(reason)) return true;
  if (/^the system cannot find the (?:file|path) specified$/i.test(reason)) return true;
  if (/^(?:AbortError|TimeoutError)$/i.test(message)) return true;
  if (/^(?:client|server) error\s+(['"])[45]\d\d\b.*\1\s+for url\b/i.test(message)) return true;
  if (/^[45]\d\d,\s*message\s*=.*,\s*url\s*=/i.test(message)) return true;
  // Node includes the remote endpoint and sometimes the local bind address.
  // Match one endpoint before splitting on colons so IPv6 survives and
  // prompts such as "connect ECONNREFUSED on a monitor" remain ordinary text.
  const detail = message.replace(/^(?:error )?(?:(?:http )?[45]\d\d )?/i, '');
  const network = detail.replace(/^(?:read|write|connect|getaddrinfo) /i, '');
  const code = network.split(/[ :]/, 1)[0];
  if (isTransferCode(code)) {
    const suffix = network.slice(code.length);
    if (!suffix || suffix.startsWith(':') || /^ [\w.:%[\]-]+(?: - Local \([^)]+\))?$/i.test(suffix)) return true;
  }
  // urllib3 can wrap IncompleteRead in a tuple. HTTP clients can also
  // return a short body diagnostic without an HTTP error status.
  if (/^(?:\(['"])?(?:connection broken:\s*)?IncompleteRead\(\d+ bytes read\b/i.test(detail)) return true;
  if (/^peer closed connection without sending complete message body\b/i.test(detail)) return true;
  const heading = detail.split(':', 1)[0].trim();
  if (/^(?:terminated|ResponseContentLengthMismatchError|response (?:body |content[- ])?length mismatch)$/i.test(heading)) return true;
  if (/^response body length does not match content[- ]length header$/i.test(heading)) return true;
  if (/^(?:socket hang up|socket closed unexpectedly|other side closed|premature close|unexpected eof|aborted)$/i.test(heading)) return true;
  if (/^(?:incomplete (?:response(?: body)?|chunked read|read|download|transfer)|response (?:ended prematurely|incomplete)|connection broken)$/i.test(heading)) return true;
  const transfer = /^(?:connection|request|fetch|download|transfer|network|socket) (?:was )?(.+)$/i.exec(heading);
  return !!transfer && /^(?:failed|failure|error|refused|reset(?: by peer)?|closed|aborted|cancell?ed|timed out|timeout|interrupted)$/i.test(transfer[1]);
}
