import { getProviderKey, DEFAULT_MODEL } from "../../../constants/models";
import { AppError } from "../../../utils/AppError";
import { hashCode } from "../../../utils/stripComments";
import { redisConnection } from "../../../config/redis";
import CONTEXT_WINDOW from "../../../constants/contextWindow";
import { IChatRepository } from "../../../domain/chat/repositories/IChatRepository";
import { IMessageRepository } from "../../../domain/chat/repositories/IMessageRepository";
import { ICodeBlockRepository } from "../../../domain/chat/repositories/ICodeBlockRepository";
import { IOutboxEventRepository } from "../../../domain/outbox/repositories/IOutboxEventRepository";
import { IDescriptionPublisher } from "../../common/ports/IDescriptionPublisher";
import { ISummaryPublisher } from "../../common/ports/ISummaryPublisher";
import { estimateTokenCount } from "../../../utils/tokenCounter";
import { ILogger } from "../../common/ports/ILogger";
import { IUnitOfWorkRepository } from "../../common/ports/IUnitOfWorkRepository";
import { IUserRepository } from "../../../domain/auth/repositories/IUserRepository";
import { injectable, inject } from "tsyringe";
import { ISaveModelReplyUseCase } from "./interfaces";
import { IMessage } from "../../../domain/chat/entities/Message";
import { ICodeBlock } from "../../../domain/chat/entities/CodeBlock";
import { IGlobalProfile } from "../../../domain/auth/entities/User";

function mergeProfileDelta(
  existing: IGlobalProfile | null,
  delta: Partial<IGlobalProfile>,
): Record<string, string | string[]> | null {
  const updates: Record<string, string | string[]> = {};
  const profile = existing || {
    tech_stack: [], environment: [], user_preferences: [],
    current_projects: [], long_term_goals: [], constraints: [], entities: [],
  } as IGlobalProfile;

  const scalarFields = ["user_name", "location", "role", "expertise_level", "response_style"] as const;
  for (const field of scalarFields) {
    if (delta[field] && delta[field] !== profile[field]) {
      updates[`globalProfile.${field}`] = String(delta[field]).slice(0, 100);
    }
  }

  const arrayFields = ["tech_stack", "environment", "current_projects", "long_term_goals", "constraints", "user_preferences", "entities"] as const;
  const MAX_ARRAY_ITEMS = 15;
  const MAX_ITEM_LENGTH = 300;

  for (const field of arrayFields) {
    const deltaItems = delta[field];
    if (deltaItems && Array.isArray(deltaItems) && deltaItems.length > 0) {
      const existingItems: string[] = (profile[field] || []).map((item) => String(item).slice(0, MAX_ITEM_LENGTH));
      const existingSet = new Set(existingItems.map((item) => item.toLowerCase()));
      const newItems = deltaItems.map((item) => String(item).slice(0, MAX_ITEM_LENGTH)).filter((item) => !existingSet.has(item.toLowerCase()));
      if (newItems.length > 0) {
        updates[`globalProfile.${field}`] = [...existingItems, ...newItems].slice(-MAX_ARRAY_ITEMS);
      }
    }
  }
  return Object.keys(updates).length > 0 ? updates : null;
}

export function extractCodeBlocks(text: string) {
  const regex = /```(\w+)?\n([\s\S]*?)```/g;
  const blocks: { language: string; code: string; hash: string }[] = [];

  let match;
  const filterLang = ["plantuml", "p5"];
  while ((match = regex.exec(text)) !== null) {
    const lang = (match[1] || "text").toLowerCase();
    const code = match[2].trim();
    if (!filterLang.includes(lang) && estimateTokenCount(code) > 60) {
      blocks.push({
        language: lang,
        code,
        hash: hashCode(code),
      });
    }
  }
  return blocks;
}

import { IRateLimitService } from "../../common/ports/IRateLimitService";
import { IDailyTokenUsageRepository } from "../../../domain/usage/repositories/IDailyTokenUsageRepository";

@injectable()
export class SaveModelReply implements ISaveModelReplyUseCase {
  constructor(
    @inject("IChatRepository") private chatRepository: IChatRepository,
    @inject("IMessageRepository") private messageRepository: IMessageRepository,
    @inject("ICodeBlockRepository")
    private codeBlockRepository: ICodeBlockRepository,
    @inject("IOutboxEventRepository")
    private outboxRepository: IOutboxEventRepository,
    @inject("IDescriptionPublisher")
    private descriptionPublisher: IDescriptionPublisher,
    @inject("ISummaryPublisher") private summaryPublisher: ISummaryPublisher,
    @inject("IUnitOfWorkRepository") private unitOfWork: IUnitOfWorkRepository,
    @inject("IUserRepository") private userRepository: IUserRepository,
    @inject("ILogger") private logger: ILogger,
    @inject("IRateLimitService")
    private rateLimitService: IRateLimitService,
    @inject("IDailyTokenUsageRepository")
    private dailyTokenUsageRepository: IDailyTokenUsageRepository,
  ) {}

  async execute(input: import("../dtos/chat.dto").SaveModelReplyInputDTO) {
    const {
      chatId,
      userId,
      parentContext,
      parentSummary,
      promptTokens,
      responseTokens,
      contents,
      model,
    } = input;
    
    let modelReply = input.modelReply;

    const chat = await this.chatRepository.findByIdAndUserId(chatId, userId);

    if (!chat) {
      throw new AppError("Chat not found", 404);
    }

    const memoryRegex = /<global_memory>\s*([\s\S]*?)\s*<\/global_memory>/g;
    let memoryMatch;
    while ((memoryMatch = memoryRegex.exec(modelReply)) !== null) {
      try {
        const delta = JSON.parse(memoryMatch[1]);
        const user = await this.userRepository.findByIdSafe(userId);
        const updates = mergeProfileDelta(user?.globalProfile || null, delta);
        if (updates) {
          await this.userRepository.findByIdAndUpdate(userId, { $set: updates });
          this.logger.info("In-band memory extracted and profile updated", { userId });
        }
      } catch (err) {
        this.logger.warn("Failed to parse in-band global memory", { error: err });
      }
      modelReply = modelReply.replace(memoryMatch[0], "").trim();
    }

    let modelMessageId: string | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let summaryOutboxEvent: any = null;
    let messageToCompress: IMessage[] = [];

    await this.unitOfWork.runInTransaction(async () => {
      const [modelMsg] = await this.messageRepository.createMany([
        { chatId, userId, role: "model", content: modelReply },
      ]);
      modelMessageId = modelMsg._id.toString();

      // Accumulate token usage
      let p5Tokens = 0;
      const p5Regex = /```p5\n([\s\S]*?)```/g;
      let p5Match;
      while ((p5Match = p5Regex.exec(modelReply)) !== null) {
        const p5Code = p5Match[1].trim();
        p5Tokens += estimateTokenCount(p5Code);
      }

      const calculatedPromptTokens =
        promptTokens !== undefined
          ? promptTokens
          : estimateTokenCount(JSON.stringify(contents || ""));
      const calculatedResponseTokens =
        responseTokens !== undefined
          ? responseTokens
          : estimateTokenCount(modelReply);

      const p5VisualizationTokens = p5Tokens;
      const mainChatOutputTokens = Math.max(
        0,
        calculatedResponseTokens - p5Tokens,
      );

      const provider = getProviderKey(model);

      await this.userRepository.findByIdAndUpdate(userId, {
        $inc: {
          [`token_usage.${provider}.mainChat.input`]: calculatedPromptTokens,
          [`token_usage.${provider}.mainChat.output`]: mainChatOutputTokens,
          [`token_usage.${provider}.mainChat.total`]:
            calculatedPromptTokens + mainChatOutputTokens,
          [`token_usage.${provider}.p5Visualization.input`]: 0,
          [`token_usage.${provider}.p5Visualization.output`]:
            p5VisualizationTokens,
          [`token_usage.${provider}.p5Visualization.total`]:
            p5VisualizationTokens,
          tokensUsed: calculatedPromptTokens + calculatedResponseTokens,
        },
      });

      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);

      const user = await this.userRepository.findByIdSafe(userId);
      const userTier = user?.tier || "free";

      await this.dailyTokenUsageRepository.upsertUsage(userId, today, userTier, {
        [`token_usage.${provider}.mainChat.input`]: calculatedPromptTokens,
        [`token_usage.${provider}.mainChat.output`]: mainChatOutputTokens,
        [`token_usage.${provider}.mainChat.total`]: calculatedPromptTokens + mainChatOutputTokens,
        [`token_usage.${provider}.p5Visualization.input`]: 0,
        [`token_usage.${provider}.p5Visualization.output`]: p5VisualizationTokens,
        [`token_usage.${provider}.p5Visualization.total`]: p5VisualizationTokens,
      });

      const activeModel = model || DEFAULT_MODEL;
      const totalTokens = calculatedPromptTokens + calculatedResponseTokens;
      try {
        await this.rateLimitService.incrementTokens(
          userId,
          activeModel,
          totalTokens,
        );

        const p5BlockCount = (modelReply.match(/```p5\n/g) || []).length;
        if (p5BlockCount > 0) {
          await this.rateLimitService.incrementCount(
            userId,
            "p5Visualizations",
            p5BlockCount,
          );
        }
      } catch (err) {
        this.logger.error("Failed to increment Redis rate limit counters", err);
      }

      const updatedChat = await this.chatRepository.update(chatId, userId, {
        $inc: { unsummarizedCount: 2 },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);

      if (!updatedChat) {
        throw new AppError("Failed to update chat", 500);
      }

      let totalUnCount = updatedChat.unsummarizedCount;
      const totalParentMessagesToCompress: IMessage[] = [];
      const lineageChatIds = [chatId];

      if (parentContext && parentContext.size > 0) {
        [...parentContext.entries()].forEach(([parentChatId, obj]) => {
          totalUnCount += obj.count;
          if (obj.count !== 0) {
            totalParentMessagesToCompress.push(...obj.messages);
          }
        });
      }

      const dropChunks=Math.floor(CONTEXT_WINDOW/2)
      
      if (updatedChat && totalUnCount >= CONTEXT_WINDOW) {
        const recent = await this.messageRepository.findRecentByChatId(
          chatId,
          CONTEXT_WINDOW,
        );
        const messagesToDrop = recent.slice(dropChunks);
        const messagesToProcess = messagesToDrop.length < dropChunks ? recent : messagesToDrop;
        const totalRecent = [...messagesToProcess, ...totalParentMessagesToCompress];
        messageToCompress = totalRecent.reverse();
        this.logger.debug(`Compressed messages for chat (dropping oldest ${dropChunks})`, {
          chatId,
          messageCount: messageToCompress.length,
        });

        await this.chatRepository.bulkResetUnsummarizedCount(
          lineageChatIds,
          userId,
        );
      }

      const codeBlocks = extractCodeBlocks(modelReply);
      let savedBlocks: ICodeBlock[] = [];

      if (codeBlocks.length > 0) {
        const newBlockDocs: Partial<ICodeBlock>[] = [];
        for (const block of codeBlocks) {
          const redisKey = `code_dedup:${block.hash}`;

          const cachedDesc = await redisConnection.get(redisKey);
          if (cachedDesc) {
            this.logger.debug("[CodeDedup] Redis cache hit for code block", {
              hash: block.hash.slice(0, 8),
            });
            continue;
          }

          const existingBlock = await this.codeBlockRepository.findByHash(
            block.hash,
          );
          if (existingBlock) {
            this.logger.debug("[CodeDedup] Database cache hit for code block", {
              hash: block.hash.slice(0, 8),
              blockId: existingBlock._id,
            });

            if (existingBlock.description) {
              await redisConnection.setex(
                redisKey,
                86400,
                existingBlock.description,
              );
            }
            continue;
          }

          newBlockDocs.push({
            userId,
            chatId,
            code: block.code,
            language: block.language,
            hash: block.hash,
            description: "",
          });
        }

        if (newBlockDocs.length > 0) {
          savedBlocks = await this.codeBlockRepository.insertMany(newBlockDocs);
          this.logger.info("[CodeDedup] New code blocks processed", {
            newBlocks: newBlockDocs.length,
            duplicates: codeBlocks.length - newBlockDocs.length,
            total: codeBlocks.length,
          });
        } else {
          this.logger.info("[CodeDedup] All code blocks were duplicates", {
            count: codeBlocks.length,
            chatId,
          });
        }
      }

      if (messageToCompress.length > 0) {
        await this.codeBlockRepository.markUndescribedAsNeedingDescription(
          chatId,
        );
        
        const outboxDoc = {
          eventType: "CHAT_SUMMARY_CREATED",
          payload: {
            sourceId: chat._id,
            sourceType: "chat_summary",
            userId,
            content: {
              messages: messageToCompress,
            },
            metadata: {
              chatId,
              previousSummary: chat.summary || parentSummary,
            },
          },
          status: "pending",
        };
        const savedOutbox = await this.outboxRepository.insertMany([outboxDoc]);
        summaryOutboxEvent = savedOutbox[0] as unknown as { _id: { toString(): string } };
      }
    });

    if (messageToCompress.length > 0) {
      const undescribedBlocks =
        await this.codeBlockRepository.findUndescribedByChatId(chatId);
      if (undescribedBlocks.length > 0) {
        const queuePayload = undescribedBlocks.map((b: ICodeBlock) => ({
          _id: b._id.toString(),
          userId: b.userId,
          chatId: b.chatId,
          code: b.code,
          language: b.language,
          hash: b.hash,
        }));
        await this.descriptionPublisher.publish(queuePayload);
        this.logger.info(
          "Context window overflow - batched blocks for description",
          { blockCount: undescribedBlocks.length, chatId },
        );
      }
    }

    if (summaryOutboxEvent) {
      await this.summaryPublisher.publish(
        summaryOutboxEvent._id.toString(),
        messageToCompress,
        chat.summary ?? undefined,
      );

      this.logger.info("Triggered memory compression", {
        chatId: chat._id.toString(),
        outboxEventId: summaryOutboxEvent._id.toString(),
      });
    }

    return { chat, modelMessageId };
  }
}
