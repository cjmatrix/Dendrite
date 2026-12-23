import { useState, useRef, useCallback, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import toast from "react-hot-toast";
import {
  classifyFile,
  type DocumentProgressEvent,
} from "../types/FileUpload";
import { uploadImage, uploadFile, streamDocumentProgress } from "../api/chatApi";

type AttachedFile = { name: string; url: string };

type DocumentUploadState = {
  documentId: string;
  fileName: string;
  stage: "upload" | "chunk";
  status: "queued" | "uploading" | "uploaded" | "chunking" | "completed" | "failed";
  progress: number;
  message?: string;
  fileUrl?: string;
};

export function useFileUpload(chatId?: string) {
  const queryClient = useQueryClient();
  const [selectedImageUrl, setSelectedImageUrl] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<AttachedFile | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [documentUpload, setDocumentUpload] = useState<DocumentUploadState | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const streamCleanupRef = useRef<(() => void) | null>(null);
  const activeDocumentIdRef = useRef<string | null>(null);
  const broadcastChannelRef = useRef<BroadcastChannel | null>(null);

  const applyProgressUpdate = useCallback(
    (event: DocumentProgressEvent, shouldBroadcast: boolean) => {
      if (chatId && event.chatId !== chatId) return;
      if (
        activeDocumentIdRef.current &&
        event.documentId !== activeDocumentIdRef.current
      ) {
        return;
      }

      activeDocumentIdRef.current = event.documentId;

      setDocumentUpload({
        documentId: event.documentId,
        fileName: event.fileName,
        stage: event.stage,
        status: event.status,
        progress: event.progress,
        message: event.message,
        fileUrl: event.cloudinaryUrl,
      });

      if (event.status === "completed" && event.cloudinaryUrl) {
        setSelectedFile({ name: event.fileName, url: event.cloudinaryUrl });
        setSelectedImageUrl(null);
        setIsUploading(false);
        if (streamCleanupRef.current) {
          streamCleanupRef.current();
          streamCleanupRef.current = null;
        }
        queryClient.invalidateQueries({ queryKey: ["documents", chatId] });
        toast.success(`Document "${event.fileName}" processed successfully!`, {
          duration: 6000,
          position: "bottom-right",
          icon: "📄",
          style: {
            background: "#18181b",
            color: "#e4e4e7",
            border: "1px solid #3f3f46",
            borderRadius: "16px",
            fontSize: "14px",
            fontWeight: "500",
            boxShadow: "0 10px 15px -3px rgba(0, 0, 0, 0.4)",
          },
        });
      } else if (event.status === "failed") {
        setIsUploading(false);
        if (streamCleanupRef.current) {
          streamCleanupRef.current();
          streamCleanupRef.current = null;
        }
      } else {
        setIsUploading(true);
      }

      if (shouldBroadcast && broadcastChannelRef.current) {
        broadcastChannelRef.current.postMessage({
          type: "document-progress",
          chatId: event.chatId,
          event,
        });
      }
    },
    [chatId, queryClient],
  );

  useEffect(() => {
    if (typeof window === "undefined" || !("BroadcastChannel" in window)) {
      return;
    }

    const channel = new BroadcastChannel("dendrites-document-progress");
    broadcastChannelRef.current = channel;

    const onMessage = (message: MessageEvent) => {
      const payload = message.data;
      if (!payload || payload.type !== "document-progress") return;
      applyProgressUpdate(payload.event as DocumentProgressEvent, false);
    };

    channel.addEventListener("message", onMessage);

    return () => {
      channel.removeEventListener("message", onMessage);
      channel.close();
      broadcastChannelRef.current = null;
    };
  }, [applyProgressUpdate]);

  useEffect(() => {
    return () => {
      if (streamCleanupRef.current) {
        streamCleanupRef.current();
        streamCleanupRef.current = null;
      }
    };
  }, []);

  const handleFileSelect = useCallback(async (file: File | null) => {
    if (!file) return;

    const classification = classifyFile(file);

    if (classification === "unsupported") {
      alert("Please choose a valid image or supported document (PDF, Office, RTF, TXT, Markdown, CSV, XML, HTML).");
      return;
    }

    setIsUploading(true);
    try {
      if (classification === "image") {
        const result = await uploadImage(file, chatId);
        setSelectedImageUrl(result.url);
        setSelectedFile(null);
        setDocumentUpload(null);
        setIsUploading(false);
      } else {
        if (!chatId) {
          throw new Error("Chat ID is required for document uploads");
        }

        setDocumentUpload({
          documentId: "",
          fileName: file.name,
          stage: "upload",
          status: "uploading",
          progress: 5,
          message: "Uploading document...",
        });
        setSelectedImageUrl(null);

        const result = await uploadFile(file, chatId, file.name, (percent) => {
          setDocumentUpload((prev) =>
            prev
              ? {
                  ...prev,
                  stage: "upload",
                  status: "uploading",
                  progress: Math.min(40, Math.max(5, Math.round(percent * 0.4))),
                  message: `Uploading document (${percent}%)...`,
                }
              : prev,
          );
        });
        activeDocumentIdRef.current = result.documentId;

        if (result.status === "completed" && result.fileUrl) {
          applyProgressUpdate(
            {
              documentId: result.documentId,
              chatId,
              userId: "",
              fileName: result.fileName,
              stage: "chunk",
              status: "completed",
              progress: 100,
              cloudinaryUrl: result.fileUrl,
              message: "Document is ready",
              timestamp: new Date().toISOString(),
            },
            true,
          );
          return;
        }

        setDocumentUpload({
          documentId: result.documentId,
          fileName: result.fileName,
          stage: result.status === "chunking" ? "chunk" : "upload",
          status: result.status,
          progress: 40,
          message: "Document queued for processing",
        });

        if (streamCleanupRef.current) {
          streamCleanupRef.current();
          streamCleanupRef.current = null;
        }

        streamCleanupRef.current = streamDocumentProgress(
          chatId,
          result.documentId,
          (event) => applyProgressUpdate(event, true),
          () => {
            setIsUploading(false);
            setDocumentUpload((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                status: "failed",
                message: "Lost real-time progress connection",
              };
            });
          },
        );
      }
    } catch (error) {
      console.error("File upload failed", error);
      
      setDocumentUpload(null);
    } finally {
      if (classification === "image") {
        setIsUploading(false);
      }
      if (fileInputRef.current) {
        fileInputRef.current.value = "";
      }
    }
  }, [chatId, applyProgressUpdate]);

  const clearImage = useCallback(() => setSelectedImageUrl(null), []);
  const clearFile = useCallback(() => {
    setSelectedFile(null);
  }, []);

  const isDocumentProcessing = !!documentUpload && documentUpload.status !== "completed";
  const canOpenSplitView = !!selectedFile && !isDocumentProcessing;

  return {
    selectedImageUrl,
    selectedFile,
    isUploading,
    documentUpload,
    isDocumentProcessing,
    canOpenSplitView,
    fileInputRef,
    handleFileSelect,
    clearImage,
    clearFile,
  };
}
