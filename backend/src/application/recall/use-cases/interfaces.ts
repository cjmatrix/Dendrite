import { IRecallCard } from "../../../domain/recall/repositories/IRecallRepository";

export interface ICreateCardUseCase {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute(userId: string, content: string, chatId: string, overallContext?: string, deckId?: string | null): Promise<any>;
}

export interface IUpdateCardUseCase {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute(userId: string, cardId: string, rating: number): Promise<any>;
}

export interface IGetDueCardsUseCase {
  execute(
    userId: string,
    options?: { deckId?: string | null; cursor?: string | null; limit?: number },
  ): Promise<{ cards: IRecallCard[]; nextCursor: string | null }>;
}

export interface IDeleteCardUseCase {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute(userId: string, cardId: string): Promise<any>;
}

export interface IClearAllCardsUseCase {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute(userId: string): Promise<any>;
}

export interface ICountDueCardsUseCase {
  execute(userId: string): Promise<number>;
}

export interface IUpdateQuestionUseCase {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute(userId: string, cardId: string, question: string): Promise<any>;
}

