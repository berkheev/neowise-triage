import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const SERVER_PATH = fileURLToPath(new URL("../server.mjs", import.meta.url));
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const DRAFT = "Спасибо за обращение. Уточним детали заявки.";

let server;
let baseUrl;

// Запускаем настоящий server.mjs на свободном порту (PORT=0) и ждём строку с адресом.
before(async () => {
  server = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  server.stderr.on("data", (chunk) => (output += chunk));
  baseUrl = await new Promise((resolve, reject) => {
    server.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (match) resolve(match[0]);
    });
    server.once("exit", (code) => reject(new Error(`Сервер завершился с кодом ${code}:\n${output}`)));
  });
});

after(() => server?.kill());

async function postRaw(body) {
  const response = await fetch(`${baseUrl}/api/triage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  return { status: response.status, body: await response.json() };
}

const postText = (text) => postRaw(JSON.stringify({ text }));

test("ready: тема и черновик для обычной заявки", async () => {
  assert.deepEqual(await postText("Когда будет доставка заказа?"), {
    status: 200,
    body: { status: "ready", topic: "delivery", draft: DRAFT },
  });
  assert.deepEqual(await postText("Какая цена подписки?"), {
    status: 200,
    body: { status: "ready", topic: "pricing", draft: DRAFT },
  });
  assert.deepEqual(await postText("Здравствуйте, есть вопрос"), {
    status: 200,
    body: { status: "ready", topic: "other", draft: DRAFT },
  });
});

const invalidBodies = {
  "пустая строка": JSON.stringify({ text: "" }),
  "только пробелы": JSON.stringify({ text: " \n\t " }),
  "нет поля text": JSON.stringify({}),
  "text не строка": JSON.stringify({ text: 42 }),
  "text = null": JSON.stringify({ text: null }),
  "битый JSON": '{"text": "Где заказ?"',
  "пустое тело": "",
  "JSON не объект": JSON.stringify(["Где заказ?"]),
};

for (const [name, body] of Object.entries(invalidBodies)) {
  test(`400 invalid_input: ${name}`, async () => {
    assert.deepEqual(await postRaw(body), { status: 400, body: { status: "invalid_input" } });
  });
}

test("413 invalid_input: тело больше 64 КБ", async () => {
  // 40 000 кириллических символов = 80 000 байт в UTF-8.
  assert.deepEqual(await postText("я".repeat(40_000)), { status: 413, body: { status: "invalid_input" } });
});

for (const label of ["[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`manual_review: ${label}`, async () => {
    assert.deepEqual(await postText(`Где мой заказ? ${label}`), { status: 200, body: MANUAL_REVIEW });
  });
}

test("manual_review: [timeout] — ждём модель не дольше 300 мс, а не 1200 мс", async () => {
  const startedAt = performance.now();
  const response = await postText("Где мой заказ? [timeout]");
  const elapsed = performance.now() - startedAt;
  assert.deepEqual(response, { status: 200, body: MANUAL_REVIEW });
  assert.ok(elapsed >= 250 && elapsed < 1000, `ответ за ${Math.round(elapsed)} мс`);
});

test("после сбоев сервер продолжает отвечать", async () => {
  await postText("[error]");
  await postText("[timeout]");
  assert.equal((await postText("Когда доставка?")).body.status, "ready");
});
