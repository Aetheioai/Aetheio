/**
 * Maps raw pdf.js, docx-preview, and exceljs errors to actionable user messages.
 */

function errorName(error: unknown): string {
  return error && typeof error === 'object' && 'name' in error
    ? String((error as { name?: unknown }).name ?? '')
    : '';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message ?? '');
  }
  return '';
}

const CORRUPT_FILE =
  'This file looks corrupt or only partially written. Download it and try opening it in its own app.';

export function describePdfLoadError(error: unknown): string {
  const name = errorName(error);
  const message = errorMessage(error);
  if (name === 'PasswordException' || /password/i.test(message)) {
    return 'This PDF is password-protected. Download it and open it in a PDF reader to enter the password.';
  }
  if (
    name === 'InvalidPDFException' ||
    /invalid pdf|not a pdf|no pdf header/i.test(message)
  ) {
    return 'This is not a valid PDF: the file may be corrupt or saved with the wrong extension.';
  }
  if (name === 'MissingPDFException' || /missing pdf/i.test(message)) {
    return 'The PDF data is incomplete. Download it and try again.';
  }
  if (name === 'UnexpectedResponseException' || /unexpected server response/i.test(message)) {
    return 'The PDF could not be read from storage. Refresh the workspace and try again.';
  }
  return message || 'This PDF could not be previewed.';
}

export function describeDocxRenderError(error: unknown): string {
  const message = errorMessage(error);
  if (/encrypted|password/i.test(message) || errorName(error) === 'PasswordException') {
    return 'This document is password-protected. Download it and open it in Word.';
  }
  if (/end of data|central directory|zip|invalid|cannot read|corrupt/i.test(message)) {
    return CORRUPT_FILE;
  }
  return message || 'This Word document could not be previewed.';
}

export function describeWorkbookError(error: unknown): string {
  const message = errorMessage(error);
  if (/password|encrypt/i.test(message)) {
    return 'This workbook is password-protected. Download it and open it in Excel.';
  }
  if (/central directory|zip|invalid|corrupt|end of data|cannot find/i.test(message)) {
    return CORRUPT_FILE;
  }
  return message || 'This workbook could not be previewed.';
}
