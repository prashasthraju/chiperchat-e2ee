import { Router } from "express";
import { z } from "zod";
import type { UserLookup } from "@cipherchat/shared";
import { pool } from "../config/db.js";
import { HttpError } from "../lib/http-error.js";
import { requireAuth } from "../middleware/auth.js";

export const usersRouter = Router();

usersRouter.use(requireAuth);

usersRouter.get("/:username", async (req, res) => {
  const username = z
    .string()
    .regex(/^[a-z0-9_]{3,32}$/)
    .parse(req.params["username"]);

  const { rows } = await pool.query<{ ready: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM devices
       WHERE user_id = u.username AND registration_id IS NOT NULL
     ) AS ready
     FROM users u WHERE u.username = $1`,
    [username]
  );

  const row = rows[0];
  if (!row) throw new HttpError(404, "NOT_FOUND", `No user named ${username}`);

  const body: UserLookup = { username, ready: row.ready };
  res.json(body);
});
