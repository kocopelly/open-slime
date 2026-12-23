// Checks for the attachment download route. Kept free of IMAP and HTTP code so
// they can be tested without a mailbox.

/** Largest attachment the route returns. Matches the default cap of the agent's pdf tool. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const PDF_MAGIC = Buffer.from("%PDF-");

export type AttachmentLike = { content?: Uint8Array };

export type PdfPick =
  | { ok: true; content: Buffer }
  | { ok: false; status: 400 | 404 | 413 | 415; error: string };

/** Accepts plain decimal positions only: "0", "1", ... Never a name. */
export function parseAttachmentIndex(raw: string): number | null {
  return /^\d{1,3}$/.test(raw) ? Number(raw) : null;
}

/** Accepts positive decimal message UIDs only. */
export function parseUid(raw: string): number | null {
  if (!/^\d{1,10}$/.test(raw)) return null;
  const uid = Number(raw);
  return uid > 0 ? uid : null;
}

/**
 * Selects one attachment by position and returns it only if it is a PDF within
 * the size cap.
 *
 * The sender controls an attachment's filename and declared content type, so
 * neither is consulted. The file counts as a PDF only when its first bytes are
 * the PDF header.
 */
export function pickPdfAttachment(
  attachments: AttachmentLike[],
  rawIndex: string,
): PdfPick {
  const index = parseAttachmentIndex(rawIndex);
  if (index === null) {
    return { ok: false, status: 400, error: "index must be a number such as 0" };
  }
  const attachment = attachments[index];
  if (!attachment || !attachment.content) {
    return {
      ok: false,
      status: 404,
      error: `this email has no attachment at index ${index}`,
    };
  }
  const content = Buffer.from(attachment.content);
  if (content.length > MAX_ATTACHMENT_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `attachment is ${content.length} bytes; the limit is ${MAX_ATTACHMENT_BYTES}`,
    };
  }
  if (!content.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    return {
      ok: false,
      status: 415,
      error: "attachment is not a PDF; only PDF attachments can be downloaded",
    };
  }
  return { ok: true, content };
}
