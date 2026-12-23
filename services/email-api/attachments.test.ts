import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_ATTACHMENT_BYTES,
  parseAttachmentIndex,
  parseUid,
  pickPdfAttachment,
} from "./attachments.ts";

const pdf = (extraBytes = 0) => ({
  content: Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(extraBytes)]),
});

test("returns a PDF attachment by position", () => {
  const result = pickPdfAttachment([{ content: Buffer.from("x") }, pdf()], "1");
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.content.subarray(0, 5).toString(), "%PDF-");
});

test("rejects a file that is not a PDF, whatever it claims to be", () => {
  const zip = { content: Buffer.from("PK\u0003\u0004 not a pdf") };
  const result = pickPdfAttachment([zip], "0");
  assert.deepEqual([result.ok, !result.ok && result.status], [false, 415]);
});

test("rejects a file where the PDF header is not at the start", () => {
  const polyglot = { content: Buffer.from("#!/bin/sh\n%PDF-1.7\n") };
  const result = pickPdfAttachment([polyglot], "0");
  assert.deepEqual([result.ok, !result.ok && result.status], [false, 415]);
});

test("rejects a PDF over the size cap and accepts one at the cap", () => {
  const header = "%PDF-1.7\n".length;
  const atCap = pickPdfAttachment([pdf(MAX_ATTACHMENT_BYTES - header)], "0");
  assert.equal(atCap.ok, true);
  const over = pickPdfAttachment([pdf(MAX_ATTACHMENT_BYTES - header + 1)], "0");
  assert.deepEqual([over.ok, !over.ok && over.status], [false, 413]);
});

test("reports a missing position as not found", () => {
  for (const [list, index] of [[[], "0"], [[pdf()], "1"], [[{}], "0"]] as const) {
    const result = pickPdfAttachment([...list], index);
    assert.deepEqual([result.ok, !result.ok && result.status], [false, 404]);
  }
});

test("accepts only plain numbers as a position", () => {
  for (const raw of ["-1", "1.5", "", "a", "../0", "0;ls", "report.pdf", "1e2", "1234"]) {
    assert.equal(parseAttachmentIndex(raw), null, raw);
    const result = pickPdfAttachment([pdf()], raw);
    assert.deepEqual([result.ok, !result.ok && result.status], [false, 400], raw);
  }
  assert.equal(parseAttachmentIndex("0"), 0);
  assert.equal(parseAttachmentIndex("12"), 12);
});

test("accepts only positive whole numbers as a message UID", () => {
  for (const raw of ["0", "-3", "1.5", "", "abc", "1:*", "12345678901"]) {
    assert.equal(parseUid(raw), null, raw);
  }
  assert.equal(parseUid("12345"), 12345);
});
