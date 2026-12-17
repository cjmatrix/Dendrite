import { injectable, inject } from "tsyringe";
import { IDeckRepository, IDeck } from "../../../domain/recall/repositories/IDeckRepository";
import { IRecallRepository } from "../../../domain/recall/repositories/IRecallRepository";
import { IGetDecksUseCase } from "./interfaces";

@injectable()
export class GetDecks implements IGetDecksUseCase {
  constructor(
    @inject("IDeckRepository") private deckRepository: IDeckRepository,
    @inject("IRecallRepository") private recallRepository: IRecallRepository
  ) {}

  async execute(
    userId: string,
    options: { query?: string; cursor?: string | null; limit?: number } = {},
  ): Promise<{ decks: IDeck[]; nextCursor: string | null }> {
    const limit = options.limit ?? 10;
    const [deckPage, stats] = await Promise.all([
      this.deckRepository.findPaginatedByUserId(userId, {
        query: options.query,
        cursor: options.cursor ?? null,
        limit,
      }),
      this.recallRepository.getDeckStatsByUserId(userId),
    ]);

    const decksWithStats = deckPage.decks.map((deck) => {
      const deckIdStr = deck._id.toString();
      const deckStat = stats.byDeck[deckIdStr];
      const latestActivityTime =
        deckStat?.latestCardTime || deck.createdAt || new Date(0);

      return {
        ...deck,
        _id: deckIdStr,
        cardCount: deckStat?.cardCount || 0,
        dueCardCount: deckStat?.dueCardCount || 0,
        latestActivityTime,
      };
    });

    return {
      decks: decksWithStats,
      nextCursor: deckPage.nextCursor,
    };
  }
}
