import { Request, Response } from "express";
import { container, inject, injectable } from "tsyringe";
import { BaseController } from "./base/BaseController";
import { IGetExplorerChildrenUseCase } from "../../application/folder/use-cases/interfaces";
import { GetExplorerChildrenQueryDTO } from "../../application/folder/dtos/explorer.dto";
import { HttpStatus } from "../constants/httpStatus";

@injectable()
export class ExplorerController extends BaseController {
  constructor(
    @inject("IGetExplorerChildrenUseCase")
    private getExplorerChildrenUseCase: IGetExplorerChildrenUseCase,
  ) {
    super();
  }

  public getChildren = async (req: Request, res: Response): Promise<void> => {
    try {
      const userId = this.validateUserAuth(req);
      const {
        parentId = null,
        cursor = null,
        limit = 100,
        sort = "asc",
        foldersOnly = false,
      } = req.query as unknown as GetExplorerChildrenQueryDTO;

      const data = await this.getExplorerChildrenUseCase.execute({
        userId,
        parentId,
        cursor,
        limit,
        sort,
        foldersOnly,
      });

      this.sendSuccess(res, data, HttpStatus.OK);
    } catch (error) {
      this.sendError(res, error);
    }
  };
}

export const explorerController = container.resolve(ExplorerController);
