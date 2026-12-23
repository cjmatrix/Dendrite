import crypto from "crypto";
import { injectable, inject } from "tsyringe";
import { IConfirmDocumentUploadUseCase } from "./interfaces";
import {
  ConfirmDocumentUploadInputDTO,
  UploadDocumentOutputDTO,
} from "../dtos/chat.dto";
import { IChatRepository } from "../../../domain/chat/repositories/IChatRepository";
import { IDocumentQueue } from "../../common/ports/IDocumentQueue";
import { IDocumentProgressPublisher } from "../../common/ports/IDocumentProgressPublisher";
import { IS3StorageService } from "../../common/ports/IS3StorageService";
import { IRateLimitService } from "../../common/ports/IRateLimitService";
import { ILogger } from "../../common/ports/ILogger";
import { FileUploadService } from "../../../services/FileUploadService";
import { UserTier } from "../../../constants/rateLimits";
import { AppError } from "../../../utils/AppError";

const MAGIC_BYTES_READ_SIZE = 4200;

@injectable()
export class ConfirmDocumentUpload implements IConfirmDocumentUploadUseCase {
  constructor(
    @inject("IChatRepository") private chatRepository: IChatRepository,
    @inject("IDocumentQueue") private documentQueue: IDocumentQueue,
    @inject("IDocumentProgressPublisher")
    private progressPublisher: IDocumentProgressPublisher,
    @inject("IS3StorageService")
    private s3StorageService: IS3StorageService,
    @inject("IRateLimitService")
    private rateLimitService: IRateLimitService,
    @inject("ILogger") private logger: ILogger,
  ) {}

  async execute(
    input: ConfirmDocumentUploadInputDTO,
  ): Promise<UploadDocumentOutputDTO> {
    const { userId, chatId, userTier, s3Key, fileName, documentId } = input;

    const expectedPrefix = `documents/${userId}/`;
    if (
      !s3Key.startsWith(expectedPrefix) ||
      s3Key.includes("..") ||
      s3Key.includes("\\")
    ) {
      throw new AppError("Invalid S3 object key", 403);
    }

    const chat = await this.chatRepository.findByIdAndUserId(chatId, userId);
    if (!chat) {
      throw new AppError("Chat not found or access denied", 404);
    }

    const head = await this.s3StorageService.headObject(s3Key);
    const uploadSizeLimits = await this.rateLimitService.getUploadSizeLimits();
    const tier = (userTier || "free") as UserTier;
    const docLimit = uploadSizeLimits[tier]?.document ?? 5 * 1024 * 1024;

    if (head.contentLength <= 0) {
      await this.s3StorageService.deleteObject(s3Key).catch(() => {});
      throw new AppError("Uploaded file is empty", 400);
    }

    if (head.contentLength > docLimit) {
      await this.s3StorageService.deleteObject(s3Key).catch(() => {});
      throw new AppError(
        `File too large for your ${tier} tier. Max limit: ${(docLimit / (1024 * 1024)).toFixed(0)}MB`,
        413,
      );
    }

    const rangeEnd = Math.min(MAGIC_BYTES_READ_SIZE - 1, head.contentLength - 1);
    const headerBuffer = await this.s3StorageService.getObjectRange(
      s3Key,
      0,
      rangeEnd,
    );

    try {
      await FileUploadService.validateDocumentFile(headerBuffer, fileName);
    } catch (error) {
      await this.s3StorageService.deleteObject(s3Key).catch(() => {});
      throw error;
    }

    try {
      await this.rateLimitService.incrementCount(userId, "documentUploads");
    } catch (err) {
      this.logger.error(
        "Failed to increment documentUploads rate limit counter",
        err,
      );
    }

    const finalDocumentId = documentId || crypto.randomUUID();
    const fileUrl = this.s3StorageService.getObjectUrl(s3Key);

    await this.progressPublisher.publish({
      documentId: finalDocumentId,
      chatId,
      userId,
      fileName,
      stage: "upload",
      status: "uploaded",
      progress: 40,
      cloudinaryUrl: fileUrl,
      message: "Uploaded to storage, queuing chunking...",
    });

    await this.documentQueue.enqueueChunkStage({
      documentId: finalDocumentId,
      cloudinaryUrl: fileUrl,
      s3Key,
      fileName,
      userId,
      chatId,
    });

    return {
      documentId: finalDocumentId,
      fileName,
      status: "chunking",
      fileUrl,
    };
  }
}
