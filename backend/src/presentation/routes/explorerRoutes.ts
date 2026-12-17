import express from "express";
import { explorerController } from "../controllers/explorerController";
import { userProtect } from "../middleware/authMiddleware";
import { validateQuery } from "../middleware/validateRequest";
import { GetExplorerChildrenQuerySchema } from "../../application/folder/dtos/explorer.dto";

const router = express.Router();

router.get(
  "/children",
  userProtect,
  validateQuery(GetExplorerChildrenQuerySchema),
  (req, res, next) => explorerController.getChildren(req, res).catch(next),
);

export default router;
