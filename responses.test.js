import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { chatJsonToResponse, toChat } from "./responses.js";

// A Codex-shaped request: developer + user messages, an earlier tool round, function + freeform tools.
const codexRequest = {
  model: "gpt-6.2-sol",
  instructions: "You are Codex.",
  input: [
    { type: "message", role: "developer", content: [{ type: "input_text", text: "sandbox: workspace-write" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "list files" }] },
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "xxx" },
    { type: "function_call", name: "shell", arguments: "{\"command\":[\"ls\"]}", call_id: "call_1" },
    { type: "function_call_output", call_id: "call_1", output: "a.txt\nb.txt" },
    { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** End Patch", call_id: "call_2" },
    { type: "custom_tool_call_output", call_id: "call_2", output: { content: "Done", success: true } },
    { type: "function_call", name: "sleep", namespace: "clock", arguments: "{\"duration_ms\":1}", call_id: "call_3" },
    { type: "function_call_output", call_id: "call_3", output: [{ type: "input_text", text: "slept" }] },
    { type: "message", role: "user", content: [{ type: "input_text", text: "now edit a.txt" }] },
    { type: "additional_tools", id: "at_1", role: "developer", tools: [
      { type: "namespace", name: "functions", description: "", tools: [{ type: "custom", name: "exec", description: "Run JS", format: { type: "grammar", syntax: "lark", definition: "start: /.+/" } }] },
      { type: "namespace", name: "clock", description: "time", tools: [{ type: "function", name: "sleep", description: "Sleep", parameters: { type: "object", properties: { duration_ms: { type: "number" } } } }] },
    ] },
  ],
  tools: [
    { type: "function", name: "shell", description: "Run a command", strict: false, parameters: { type: "object", properties: { command: { type: "array", items: { type: "string" } } } } },
    { type: "custom", name: "apply_patch", description: "Edit files", format: { type: "grammar", syntax: "lark", definition: "start: patch" } },
    { type: "web_search" },
  ],
  tool_choice: "auto",
  parallel_tool_calls: false,
  reasoning: { effort: "medium", summary: "auto" },
  store: false,
  stream: true,
  include: ["reasoning.encrypted_content"],
  prompt_cache_key: "abc",
};

test("Responses request becomes a Chat Completions request", () => {
  const { chat, ctx } = toChat(structuredClone(codexRequest));
  assert.equal(chat.stream, true);
  assert.deepEqual(chat.stream_options, { include_usage: true });
  assert.deepEqual(chat.messages.map((m) => m.role), ["system", "system", "user", "assistant", "tool", "assistant", "tool", "assistant", "tool", "user"]);
  assert.equal(chat.messages[0].content, "You are Codex.");
  assert.equal(chat.messages[3].tool_calls[0].function.name, "shell");
  assert.equal(chat.messages[4].tool_call_id, "call_1");
  assert.deepEqual(JSON.parse(chat.messages[5].tool_calls[0].function.arguments), { input: "*** Begin Patch\n*** End Patch" });
  assert.equal(chat.messages[6].content, "Done");
  assert.equal(chat.messages[7].tool_calls[0].function.name, "clock__sleep");
  assert.equal(chat.messages[8].content, "slept");
  assert.deepEqual(chat.tools.map((t) => t.function.name), ["shell", "apply_patch", "exec", "clock__sleep"]); // web_search dropped
  assert.ok(ctx.custom.has("exec"));
  assert.equal(chat.tool_choice, "auto");
  assert.equal(chat.parallel_tool_calls, false);
  assert.ok(ctx.custom.has("apply_patch"));
  for (const k of ["input", "instructions", "reasoning", "store", "include", "prompt_cache_key"]) assert.equal(k in chat, false);
});

test("non-streaming chat JSON becomes a Responses object", () => {
  const { ctx } = toChat(structuredClone(codexRequest));
  const r = chatJsonToResponse({
    model: "m", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    choices: [{ message: { content: "hi", tool_calls: [{ id: "c9", function: { name: "apply_patch", arguments: "{\"input\":\"P\"}" } }] } }],
  }, ctx);
  assert.equal(r.output[0].content[0].text, "hi");
  assert.deepEqual({ type: r.output[1].type, input: r.output[1].input, call_id: r.output[1].call_id }, { type: "custom_tool_call", input: "P", call_id: "c9" });
  assert.equal(r.usage.total_tokens, 15);
});

test("router serves /v1/responses through /v1/chat/completions (mock upstream only)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cosmohub-resp-"));
  const seen = [];
  let mode = "text";
  const upstream = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "primary" }, { id: "backup" }] }));
    }
    let body = "";
    for await (const c of req) body += c;
    seen.push({ path: req.url, body: JSON.parse(body) });
    if (req.url === "/v1/responses") { res.writeHead(410); return res.end("{}"); }
    const model = JSON.parse(body).model;
    if (model === "primary" && mode === "fallback") { res.writeHead(503); return res.end("{\"error\":{\"message\":\"maintenance\"}}"); }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    send({ model, choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "thinking" } }] });
    if (mode === "tools") {
      send({ model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "shell", arguments: "{\"comm" } }] } }] });
      send({ model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "and\":[\"ls\"]}" } }] } }] });
      send({ model, choices: [{ index: 0, delta: { tool_calls: [{ index: 2, id: "call_c", type: "function", function: { name: "clock__sleep", arguments: "{}" } }] } }] });
      send({ model, choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "call_b", type: "function", function: { name: "apply_patch", arguments: "{\"input\":\"*** Begin Patch\\n*** End Patch\"}" } }] } }] });
      send({ model, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    } else {
      send({ model, choices: [{ index: 0, delta: { content: "Hel" } }] });
      send({ model, choices: [{ index: 0, delta: { content: "lo" }, finish_reason: "stop" }] });
    }
    send({ model, choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } });
    res.end("data: [DONE]\n\n");
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const reservation = http.createServer();
  await new Promise((r) => reservation.listen(0, "127.0.0.1", r));
  const port = reservation.address().port;
  await new Promise((r) => reservation.close(r));
  const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
  const conf = join(dir, "config.json");
  writeFileSync(conf, JSON.stringify({ ...config, upstream: `http://127.0.0.1:${upstream.address().port}`, port, modelRefreshSeconds: 3600,
    chains: { ...config.chains, codex: ["primary", "backup"] } }));
  const child = spawn(process.execPath, [fileURLToPath(new URL("./router.js", import.meta.url))], {
    env: { ...process.env, COSMOSHUB_API_KEY: "mock-key", COSMOHUB_CONFIG: conf, COSMOHUB_STATE_DIR: dir, COSMOHUB_PORT: String(port) },
    stdio: ["ignore", "ignore", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null) { const e = once(child, "exit"); child.kill(); await e; }
    await new Promise((r) => upstream.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + "/health")).ok) break; } catch {} await delay(50); }
  const token = readFileSync(join(dir, "router-token"), "utf8").trim();

  async function events() {
    const r = await fetch(base + "/v1/responses", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(codexRequest),
    });
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /event-stream/);
    const text = await r.text();
    return { model: r.headers.get("x-cosmohub-model"), list: text.split("\n\n").filter(Boolean).map((b) => JSON.parse(b.split("\n").find((l) => l.startsWith("data: ")).slice(6))) };
  }

  let { list } = await events();
  assert.equal(seen.at(-1).path, "/v1/chat/completions");
  assert.equal(seen.some((s) => s.path === "/v1/responses"), false);
  assert.equal(list[0].type, "response.created");
  assert.equal(list.at(-1).type, "response.completed");
  assert.equal(list.filter((e) => e.type === "response.output_text.delta").map((e) => e.delta).join(""), "Hello");
  const done = list.at(-1).response;
  assert.deepEqual(done.output.map((o) => o.type), ["reasoning", "message"]);
  assert.equal(done.output[1].content[0].text, "Hello");
  assert.equal(done.output[0].content[0].text, "thinking");
  assert.deepEqual([done.usage.input_tokens, done.usage.output_tokens, done.usage.total_tokens], [7, 3, 10]);
  assert.deepEqual(list.map((e) => e.sequence_number), list.map((_, i) => i));

  mode = "tools";
  ({ list } = await events());
  const items = list.filter((e) => e.type === "response.output_item.done").map((e) => e.item);
  assert.deepEqual(items.map((i) => i.type), ["reasoning", "function_call", "custom_tool_call", "function_call"]);
  assert.deepEqual([items[3].name, items[3].namespace], ["sleep", "clock"]);
  assert.equal("namespace" in items[1], false);
  assert.deepEqual(JSON.parse(items[1].arguments), { command: ["ls"] });
  assert.equal(items[1].call_id, "call_a");
  assert.equal(items[2].input, "*** Begin Patch\n*** End Patch");
  assert.equal(list.at(-1).type, "response.completed");

  mode = "fallback";
  const r = await events();
  assert.equal(r.model, "backup"); // the fallback chain still works for translated requests
  assert.equal(r.list.at(-1).type, "response.completed");
});
