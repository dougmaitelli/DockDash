import { type RequestHandler, Router } from "express";

import { type ApplyComposeUpdate, applyComposeUpdateSchema } from "@shared/requestSchemas.js";

import { ComposeFilePolicyError } from "../lib/composeFilePolicy.js";
import { logger } from "../lib/logService.js";
import { validateBody } from "../middleware/validateRequest.js";
import { ComposeConflict, composeFileService } from "../services/composeFileService.js";

const router = Router();
const resolve: RequestHandler = async (req, res) => {
  const reading = req.method === "GET" || req.method === "HEAD";

  res.set("Cache-Control", "no-store");
  try {
    const pin = await composeFileService.resolve(
      String(req.params.id),
      reading ? undefined : (req.body as ApplyComposeUpdate),
    );

    if (!reading && !pin) return res.sendStatus(409);

    return res.json(pin);
  } catch (err) {
    if (err instanceof ComposeFilePolicyError) return res.status(422).json({ error: err.message });

    if (err instanceof ComposeConflict && !reading) return res.sendStatus(409);

    logger.warn(`Compose ${req.method} unavailable for service ${req.params.id}:`, err);

    return res.status(503).json({ error: "Compose file temporarily unavailable" });
  }
};

router
  .route("/services/:id/compose")
  .get(resolve)
  .patch(validateBody(applyComposeUpdateSchema), resolve);
export default router;
