import { createRequire } from "module";
import express from "express";
import type { Express } from "express";

const require = createRequire(import.meta.url);
const pino = require("pino");

const logger = pino();

const PORT: number = parseInt(process.env.PORT || '8080');
const app: Express = express();

function getRandomNumber(min: number, max: number) {
  return Math.floor(Math.random() * (max - min + 1) + min);
}

app.get('/rolldice', (_req, res) => {
  const roll = getRandomNumber(1, 6);
  logger.info(
    { "http.route": "/rolldice", "roll.value": roll },
    `Rolled a ${roll}`
  );
  res.send(roll.toString());
});

app.listen(PORT, () => {
  logger.info(`Listening for requests on http://localhost:${PORT}`);
});
