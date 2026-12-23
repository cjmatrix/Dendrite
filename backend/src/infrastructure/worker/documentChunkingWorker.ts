import { Worker } from "bullmq";
import fs from "fs";
import { container } from "tsyringe";
import { redisConfig } from "../../config/redis";
import { ProcessDocumentUpload } from "../../application/worker/use-cases/ProcessDocumentUpload";
import { ProcessDocumentChunking } from "../../application/worker/use-cases/ProcessDocumentChunking";
import { ILogger } from "../../application/common/ports/ILogger";
import { IS3StorageService } from "../../application/common/ports/IS3StorageService";
import { FileUploadService } from "../../services/FileUploadService";
import { documentChunkingQueue } from "../queue/bullMqDocumentQueueInstance";

interface DocumentUploadJobData {
  stage: "upload";
  documentId: string;
  tempFilePath: string;
  fileName: string;
  userId: string;
  chatId: string;
  createdAt: string;
}

interface DocumentChunkJobData {
  stage: "chunk";
  documentId: string;
  cloudinaryUrl: string;
  filePath?: string;
  s3Key?: string;
  fileName: string;
  userId: string;
  chatId: string;
}

type DocumentJobData = DocumentUploadJobData | DocumentChunkJobData;

new Worker(
  "document-chunking",
  async (job) => {
    const data = job.data as DocumentJobData;
    const logger = container.resolve<ILogger>("ILogger");

    logger.info(`Processing document: ${data.documentId} | Stage: ${data.stage}`);

    try {
      if (data.stage === "upload") {
        await job.updateProgress(5);

        const uploadUseCase = container.resolve(ProcessDocumentUpload);
        const result = await uploadUseCase.execute({
          documentId: data.documentId,
          tempFilePath: data.tempFilePath,
          fileName: data.fileName,
          userId: data.userId,
          chatId: data.chatId,
        });

        await job.updateProgress(40);

        return {
          stage: "upload",
          status: "complete",
          cloudinaryUrl: result.cloudinaryUrl,
          nextStage: "chunk",
        };
      }

      if (data.stage === "chunk") {
        let localTempPath: string | undefined =
          data.filePath && fs.existsSync(data.filePath)
            ? data.filePath
            : undefined;

        try {
          if (!localTempPath && data.s3Key) {
            localTempPath = FileUploadService.generateTempFilePath(
              data.fileName,
            );
            const s3Storage =
              container.resolve<IS3StorageService>("IS3StorageService");
            logger.info(
              `Downloading document from S3 (${data.s3Key}) to worker temp file: ${localTempPath}`,
            );
            await s3Storage.downloadToTempFile(data.s3Key, localTempPath);
          }

          const processingPath = localTempPath || data.cloudinaryUrl;

          if (!processingPath) {
            throw new Error(
              "Neither filePath, s3Key, nor fileUrl provided for chunking stage",
            );
          }

          await job.updateProgress(20);

          const chunkingUseCase = container.resolve(ProcessDocumentChunking);
          await chunkingUseCase.execute({
            filePath: processingPath,
            userId: data.userId,
            chatId: data.chatId,
            fileName: data.fileName,
            cloudinaryUrl: data.cloudinaryUrl,
            documentId: data.documentId,
          });

          await job.updateProgress(100);

          return {
            stage: "chunk",
            status: "complete",
            documentId: data.documentId,
          };
        } finally {
          if (localTempPath && fs.existsSync(localTempPath)) {
            fs.unlinkSync(localTempPath);
            logger.info(
              `Cleaned up temp file after chunking: ${localTempPath}`,
            );
          }
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      throw new Error(`Unknown stage: ${(data as any).stage}`);
    } catch (error: unknown) {
      logger.error(
        `Error processing document ${data.documentId}: ${(error as Error).message}`,
      );

      // Cleanup temp files on error
      if (data.stage === "upload" && fs.existsSync(data.tempFilePath)) {
        fs.unlinkSync(data.tempFilePath);
      } else if (
        data.stage === "chunk" &&
        data.filePath &&
        fs.existsSync(data.filePath)
      ) {
        fs.unlinkSync(data.filePath);
      }

      throw error;
    }
  },
  {
    connection: redisConfig,
    concurrency: 2,
  },
);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
documentChunkingQueue.on("completed" as any, (job: any) => {
  const { stage, documentId } = job.data;
  console.log(`Document job completed: ${documentId} | Stage: ${stage}`);
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
documentChunkingQueue.on("failed" as any, (job: any, err: any) => {
  const { stage, documentId } = job.data;
  console.error(
    `Document job failed: ${documentId} | Stage: ${stage} | Error: ${err.message}`,
  );
});

export default documentChunkingQueue;
