import { injectable, inject } from "tsyringe";
import { IRecallRepository } from '../../../domain/recall/repositories/IRecallRepository';
import { IGetDueCardsUseCase } from "./interfaces";

@injectable()
export class GetDueCards implements IGetDueCardsUseCase {
  constructor(
    @inject("IRecallRepository") private recallRepository: IRecallRepository
  ) {}

  async execute(
    userId: string,
    options: { deckId?: string | null; cursor?: string | null; limit?: number } = {},
  ) {
    const now = new Date();
    const limit = options.limit ?? 15;
    return await this.recallRepository.findDueCardsPaginated(userId, now, {
      deckId: options.deckId,
      cursor: options.cursor ?? null,
      limit,
    });
  }
}
