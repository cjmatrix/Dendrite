import crypto from "crypto";
import { injectable, inject } from "tsyringe";
import { IRequestDocumentUploadUrlUseCase } from "./interfaces";
import {
  RequestDocumentUploadUrlInputDTO,
  RequestDocumentUploadUrlOutputDTO,
} from "../dtos/chat.dto";
import { IChatRepository } from "../../../domain/chat/repositories/IChatRepository";
import { IUploadedDocumentRepository } from "../../../domain/chat/repositories/IUploadedDocumentRepository";
import { IContentHashRepository } from "../../../domain/chat/repositories/IContentHashRepository";
import { IDocumentProgressPublisher } from "../../common/ports/IDocumentProgressPublisher";
import { IS3StorageService } from "../../common/ports/IS3StorageService";
import { IRateLimitService } from "../../common/ports/IRateLimitService";
import { ILogger } from "../../common/ports/ILogger";
import { FileUploadService } from "../../../services/FileUploadService";
import { UserTier } from "../../../constants/rateLimits";
import { AppError } from "../../../utils/AppError";

@injectable()
export class RequestDocumentUploadUrl implements IRequestDocumentUploadUrlUseCase {
  constructor(
    @inject("IChatRepository") private chatRepository: IChatRepository,
    @inject("IUploadedDocumentRepository")
    private uploadedDocumentRepository: IUploadedDocumentRepository,
    @inject("IContentHashRepository")
    private contentHashRepository: IContentHashRepository,
    @inject("IDocumentProgressPublisher")
    private progressPublisher: IDocumentProgressPublisher,
    @inject("IS3StorageService")
    private s3StorageService: IS3StorageService,
    @inject("IRateLimitService")
    private rateLimitService: IRateLimitService,
    @inject("ILogger") private logger: ILogger,
  ) {}

  async execute(
    input: RequestDocumentUploadUrlInputDTO,
  ): Promise<RequestDocumentUploadUrlOutputDTO> {
    const {
      userId,
      chatId,
      userTier,
      fileName,
      fileSize,
      contentType,
      contentHash,
    } = input;

    const chat = await this.chatRepository.findByIdAndUserId(chatId, userId);
    if (!chat) {
      throw new AppError("Chat not found or access denied", 404);
    }

    if (!FileUploadService.isAllowedDocumentExtension(fileName)) {
      throw new AppError(
        "Unsupported file type. Allowed: PDF, Office docs (Word, Excel, PowerPoint), RTF, TXT, Markdown, CSV, XML, and HTML.",
        415,
      );
    }

    const uploadSizeLimits = await this.rateLimitService.getUploadSizeLimits();
    const tier = (userTier || "free") as UserTier;
    const docLimit = uploadSizeLimits[tier]?.document ?? 5 * 1024 * 1024;

    if (fileSize <= 0) {
      throw new AppError("Uploaded file is empty", 400);
    }

    if (fileSize > docLimit) {
      throw new AppError(
        `File too large for your ${tier} tier. Max limit: ${(docLimit / (1024 * 1024)).toFixed(0)}MB`,
        413,
      );
    }

    const documentId = crypto.randomUUID();

    if (contentHash) {
      const normalizedHash = contentHash.toLowerCase();
      const hashRecord =
        await this.contentHashRepository.findByHash(normalizedHash);

      if (hashRecord) {
        this.logger.info(
          `Pre-upload document cache HIT for hash: ${normalizedHash}. Skipping S3 upload and chunking.`,
        );

        try {
          await this.rateLimitService.incrementCount(userId, "documentUploads");
        } catch (err) {
          this.logger.error(
            "Failed to increment documentUploads rate limit counter",
            err,
          );
        }

        if (hashRecord.status === "expired") {
          hashRecord.status = "active";
          hashRecord.expireAt = null;
          await this.contentHashRepository.save(hashRecord);
        }

        const existingUpload =
          await this.uploadedDocumentRepository.findByChatIdAndFilename(
            chatId,
            fileName,
          );

        if (existingUpload) {
          await this.progressPublisher.publish({
            documentId,
            chatId,
            userId,
            fileName,
            stage: "chunk",
            status: "completed",
            progress: 100,
            cloudinaryUrl: existingUpload.fileUrl,
            message: "Document is ready (already exists in chat)",
          });

          return {
            cacheHit: true,
            documentId,
            fileName,
            status: "completed",
            fileUrl: existingUpload.fileUrl,
          };
        }

        const extension = fileName.split(".").pop() || "pdf";

        const uploadedDoc = await this.uploadedDocumentRepository.create({
          chatId,
          userId,
          fileType: "document",
          filename: fileName,
          extension,
          fileUrl: hashRecord.fileUrl,
          contentHash: normalizedHash,
        });

        await this.chatRepository.addDocumentToChat(
          { chatId, userId },
          uploadedDoc._id,
        );

        await this.progressPublisher.publish({
          documentId,
          chatId,
          userId,
          fileName,
          stage: "chunk",
          status: "completed",
          progress: 100,
          cloudinaryUrl: hashRecord.fileUrl,
          message: "Document is ready (loaded from cache)",
        });

        return {
          cacheHit: true,
          documentId,
          fileName,
          status: "completed",
          fileUrl: hashRecord.fileUrl,
        };
      }
    }

    const s3Key = this.s3StorageService.buildDocumentKey(userId, fileName);
    const uploadUrl = await this.s3StorageService.createPresignedUploadUrl({
      key: s3Key,
      contentType: contentType || "application/octet-stream",
      contentLength: fileSize,
      expiresInSeconds: 300,
    });

    return {
      cacheHit: false,
      documentId,
      fileName,
      status: "awaiting_upload",
      uploadUrl,
      s3Key,
    };
  }
}
