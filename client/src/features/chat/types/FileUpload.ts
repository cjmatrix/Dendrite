export interface ImageUploadResult {
  type: "image";
  url: string;
}

export interface DocumentUploadResult {
  type: "document";
  documentId: string;
  fileName: string;
  status: "queued" | "uploading" | "uploaded" | "chunking" | "completed" | "failed";
  fileUrl?: string;
}

export type UploadResult = ImageUploadResult | DocumentUploadResult;

export interface DocumentProgressEvent {
  documentId: string;
  chatId: string;
  userId: string;
  fileName: string;
  stage: "upload" | "chunk";
  status: "queued" | "uploading" | "uploaded" | "chunking" | "completed" | "failed";
  progress: number;
  cloudinaryUrl?: string;
  message?: string;
  timestamp: string;
}


export const ALLOWED_DOCUMENT_MIME_TYPES = new Set([
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/xml",
  "text/xml",
  "text/html",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/rtf",
]);


export const ALLOWED_DOCUMENT_EXTENSIONS = new Set([
  ".pdf", ".txt", ".md", ".csv", ".xml", ".html",
  ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".rtf",
]);

export const DOCUMENT_INPUT_ACCEPT =
  "image/*,.pdf,.txt,.md,.csv,.xml,.html,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.rtf";


export function classifyFile(file: File): "image" | "document" | "unsupported" {
  if (file.type.startsWith("image/")) return "image";

  const ext = file.name.includes(".")
    ? `.${file.name.split(".").pop()?.toLowerCase()}`
    : "";

  if (ALLOWED_DOCUMENT_MIME_TYPES.has(file.type) || ALLOWED_DOCUMENT_EXTENSIONS.has(ext)) {
    return "document";
  }

  return "unsupported";
}
