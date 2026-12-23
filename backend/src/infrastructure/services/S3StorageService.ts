import crypto from "crypto";
import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { injectable } from "tsyringe";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  IS3StorageService,
  PresignedUploadUrlInput,
  S3ObjectHead,
} from "../../application/common/ports/IS3StorageService";
import { AppError } from "../../utils/AppError";

@injectable()
export class S3StorageService implements IS3StorageService {
  private client: S3Client | null = null;
  private cachedRegion: string | null = null;

  private getConfig(): { bucket: string; region: string; publicBaseUrl?: string } {
    const bucket = process.env.AWS_S3_BUCKET;
    const region = process.env.AWS_REGION;

    if (!bucket || !region) {
      throw new AppError(
        "AWS S3 is not configured. Set AWS_REGION and AWS_S3_BUCKET in environment variables.",
        500,
      );
    }

    return {
      bucket,
      region,
      publicBaseUrl: process.env.AWS_S3_PUBLIC_BASE_URL?.replace(/\/+$/, ""),
    };
  }

  private getClient(): S3Client {
    const { region } = this.getConfig();

    if (!this.client || this.cachedRegion !== region) {
      const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
      const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;

      this.client = new S3Client({
        region,
        ...(accessKeyId && secretAccessKey
          ? { credentials: { accessKeyId, secretAccessKey } }
          : {}),
      });
      this.cachedRegion = region;
    }

    return this.client;
  }

  buildDocumentKey(userId: string, fileName: string): string {
    const baseName = path.basename(fileName || "document");
    const safeName = baseName.replace(/[^a-zA-Z0-9._-]/g, "_") || "document";
    return `documents/${userId}/${crypto.randomUUID()}-${safeName}`;
  }

  getObjectUrl(key: string): string {
    const { bucket, region, publicBaseUrl } = this.getConfig();
    const encodedKey = key
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");

    if (publicBaseUrl) {
      return `${publicBaseUrl}/${encodedKey}`;
    }

    return `https://${bucket}.s3.${region}.amazonaws.com/${encodedKey}`;
  }

  async createPresignedUploadUrl(
    input: PresignedUploadUrlInput,
  ): Promise<string> {
    const { bucket } = this.getConfig();
    const client = this.getClient();

    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: input.key,
      ContentType: input.contentType || "application/octet-stream",
      ContentLength: input.contentLength,
    });

    return getSignedUrl(client, command, {
      expiresIn: input.expiresInSeconds ?? 300,
    });
  }

  async headObject(key: string): Promise<S3ObjectHead> {
    const { bucket } = this.getConfig();
    const client = this.getClient();

    try {
      const response = await client.send(
        new HeadObjectCommand({
          Bucket: bucket,
          Key: key,
        }),
      );

      return {
        contentLength: response.ContentLength ?? 0,
        contentType: response.ContentType,
        eTag: response.ETag,
      };
    } catch (error: unknown) {
      const status = (error as { $metadata?: { httpStatusCode?: number } })
        ?.$metadata?.httpStatusCode;
      if (status === 404) {
        throw new AppError(
          "Uploaded file was not found in S3 storage. Please retry uploading.",
          404,
        );
      }
      throw error;
    }
  }

  async getObjectRange(
    key: string,
    startByte: number,
    endByte: number,
  ): Promise<Buffer> {
    const { bucket } = this.getConfig();
    const client = this.getClient();

    const response = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
        Range: `bytes=${startByte}-${endByte}`,
      }),
    );

    if (!response.Body) {
      throw new AppError("Failed to read uploaded file header from S3", 500);
    }

    const bytes = await response.Body.transformToByteArray();
    return Buffer.from(bytes);
  }

  async downloadToTempFile(key: string, destPath: string): Promise<void> {
    const { bucket } = this.getConfig();
    const client = this.getClient();

    const dir = path.dirname(destPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const response = await client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
    );

    if (!response.Body) {
      throw new AppError(`S3 object body is empty for key: ${key}`, 500);
    }

    const readable =
      response.Body instanceof Readable
        ? response.Body
        : Readable.fromWeb(
            response.Body.transformToWebStream() as Parameters<
              typeof Readable.fromWeb
            >[0],
          );

    await pipeline(readable, fs.createWriteStream(destPath));
  }

  async deleteObject(key: string): Promise<void> {
    const { bucket } = this.getConfig();
    const client = this.getClient();

    await client.send(
      new DeleteObjectCommand({
        Bucket: bucket,
        Key: key,
      }),
    );
  }
}
