export interface PresignedUploadUrlInput {
  key: string;
  contentType: string;
  contentLength: number;
  expiresInSeconds?: number;
}

export interface S3ObjectHead {
  contentLength: number;
  contentType?: string;
  eTag?: string;
}

export interface IS3StorageService {
  buildDocumentKey(userId: string, fileName: string): string;
  getObjectUrl(key: string): string;
  createPresignedUploadUrl(input: PresignedUploadUrlInput): Promise<string>;
  headObject(key: string): Promise<S3ObjectHead>;
  getObjectRange(key: string, startByte: number, endByte: number): Promise<Buffer>;
  downloadToTempFile(key: string, destPath: string): Promise<void>;
  deleteObject(key: string): Promise<void>;
}
