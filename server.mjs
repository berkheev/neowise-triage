import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { classify } from "./mock-ai.mjs";

const MODEL_TIMEOUT_MS = 300;
const MAX_BODY_BYTES = 64 * 1024;
const TOPICS = ["delivery", "pricing", "other"];
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

const html = await readFile(new URL("./index.html", import.meta.url));

class ModelTimeoutError extends Error {}

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

// Читает тело целиком. Если оно больше лимита, возвращает null: остаток дочитываем,
// но не храним, чтобы клиент получил нормальный ответ 413, а не обрыв соединения.
async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size <= MAX_BODY_BYTES ? Buffer.concat(chunks).toString("utf8") : null;
}

// Текст заявки или null, если тело не JSON с непустой строкой в поле text.
function parseRequestText(body) {
  let text;
  try {
    text = JSON.parse(body)?.text;
  } catch {
    return null;
  }
  if (typeof text !== "string" || text.trim() === "") return null;
  return text.trim();
}

// Ждём модель не дольше MODEL_TIMEOUT_MS. По таймауту отменяем запрос через signal.
// Promise.race держит лимит, даже если провайдер signal не поддерживает.
async function classifyWithTimeout(text) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new ModelTimeoutError(`Модель не ответила за ${MODEL_TIMEOUT_MS} мс`));
      controller.abort();
    }, MODEL_TIMEOUT_MS);
  });
  try {
    return await Promise.race([classify(text, { signal: controller.signal }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Ответ модели не доверяем: нужен JSON с темой из списка и непустым черновиком.
// Наружу отдаём только эти два поля. Иначе null.
function parseModelReply(raw) {
  let reply;
  try {
    reply = JSON.parse(raw);
  } catch {
    return null;
  }
  const topic = reply?.topic;
  const draft = reply?.draft;
  if (!TOPICS.includes(topic)) return null;
  if (typeof draft !== "string" || draft.trim() === "") return null;
  return { topic, draft: draft.trim() };
}

function manualReview(response, reason) {
  // Текст заявки в лог не пишем: там могут быть персональные данные.
  console.warn(`triage: manual_review (${reason})`);
  json(response, 200, MANUAL_REVIEW);
}

async function handleTriage(request, response) {
  const body = await readBody(request);
  if (body === null) return json(response, 413, { status: "invalid_input" });

  const text = parseRequestText(body);
  if (text === null) return json(response, 400, { status: "invalid_input" });

  let raw;
  try {
    raw = await classifyWithTimeout(text);
  } catch (error) {
    return manualReview(response, error instanceof ModelTimeoutError ? "timeout" : "model_error");
  }

  const reply = parseModelReply(raw);
  if (reply === null) return manualReview(response, "invalid_model_reply");
  return json(response, 200, { status: "ready", topic: reply.topic, draft: reply.draft });
}

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(html);
    return;
  }
  if (request.method !== "POST" || request.url !== "/api/triage") {
    return json(response, 404, { status: "not_found" });
  }
  try {
    await handleTriage(request, response);
  } catch (error) {
    console.error(error);
    if (!response.headersSent) json(response, 500, { status: "server_error" });
  }
});

server.listen(Number(process.env.PORT || 3000), "127.0.0.1", () => {
  console.log(`Listening on http://127.0.0.1:${server.address().port}`);
});
