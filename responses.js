// OpenAI Responses API <-> Chat Completions translation.
// CosmosHub removed /v1/responses on 2026-11-17, but Codex CLI only speaks the Responses API.
// The router turns Codex's /v1/responses requests into /v1/chat/completions requests and turns the
// (streamed) answer back into Responses events, so Codex keeps working through CosmosHub.
import { randomBytes } from "node:crypto";

const rid = (p) => `${p}_${randomBytes(12).toString("hex")}`;

// ---------- request: Responses -> Chat Completions ----------

function textOf(content) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return typeof content.text === "string" ? content.text : JSON.stringify(content);
  return content.map((c) => (typeof c === "string" ? c : c?.text ?? "")).filter(Boolean).join("\n");
}

// Message content keeps images (input_image) as chat image_url parts; text-only content becomes a string.
function chatContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return textOf(content);
  const parts = [];
  for (const c of content) {
    if (c?.type === "input_image" && (c.image_url || c.file_id)) {
      parts.push({ type: "image_url", image_url: { url: c.image_url ?? c.file_id } });
    } else {
      const t = typeof c === "string" ? c : c?.text;
      if (t) parts.push({ type: "text", text: t });
    }
  }
  if (parts.every((p) => p.type === "text")) return parts.map((p) => p.text).join("\n");
  return parts;
}

// A function/custom tool output may be a string, {content, success} or a list of content items.
function outputText(output) {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return textOf(output);
  if (output && typeof output === "object") {
    if (typeof output.content === "string") return output.content;
    if (Array.isArray(output.content)) return textOf(output.content);
  }
  return JSON.stringify(output ?? "");
}

const CUSTOM_ARG = "input";
// Codex groups tools in namespaces ("functions", "clock", "collaboration", ...). Tools in "functions" are
// called by their bare name; the others carry `namespace` on the call. Chat tool names can't hold a dot,
// so a namespaced tool is exposed to the chat model as "<namespace>__<name>".
const DEFAULT_NS = "functions";
const chatName = (name, ns) => (ns && ns !== DEFAULT_NS ? `${ns}__${name}` : name);

function flattenTools(tools, ns = null, out = []) {
  for (const t of tools ?? []) {
    if (t?.type === "namespace" && Array.isArray(t.tools)) flattenTools(t.tools, t.name, out);
    else if (t) out.push({ tool: t, ns });
  }
  return out;
}

function convertTools(tools, ctx) {
  const out = [];
  for (const { tool: t, ns } of flattenTools(tools)) {
    const name = chatName(t?.name, ns);
    if (t?.name && out.some((o) => o.function.name === name)) continue;
    if (t?.name) ctx.names.set(name, { name: t.name, namespace: ns && ns !== DEFAULT_NS ? ns : null });
    if (t?.type === "function" && t.name) {
      out.push({ type: "function", function: { name, description: t.description ?? "", parameters: t.parameters ?? { type: "object", properties: {} } } });
    } else if (t?.type === "custom" && t.name) {
      // Freeform tools (exec, apply_patch) take raw text; chat models get a function with one string argument.
      ctx.custom.add(name);
      let description = t.description ?? "";
      if (t.format?.definition) description += `\n\nThe "${CUSTOM_ARG}" argument is raw text in this ${t.format.syntax ?? ""} grammar:\n${t.format.definition}`;
      out.push({
        type: "function",
        function: {
          name,
          description,
          parameters: { type: "object", properties: { [CUSTOM_ARG]: { type: "string", description: "The raw tool input" } }, required: [CUSTOM_ARG] },
        },
      });
    }
    // Hosted tools (web_search, local_shell, image_generation, ...) have no Chat Completions equivalent: dropped.
  }
  return out;
}

export function toChat(body) {
  const ctx = { custom: new Set(), names: new Map(), model: body.model, stream: body.stream === true };
  const messages = [];
  if (body.instructions) messages.push({ role: "system", content: String(body.instructions) });

  const input = typeof body.input === "string" ? [{ type: "message", role: "user", content: body.input }] : body.input ?? [];
  let pendingCalls = null; // assistant message collecting consecutive tool calls
  const flush = () => { pendingCalls = null; };

  const toolDefs = [...(body.tools ?? [])];
  for (const item of input) {
    const type = item?.type ?? (item?.role ? "message" : undefined);
    if (type === "additional_tools") {
      toolDefs.push(...(item.tools ?? []));
    } else if (type === "message") {
      flush();
      const role = item.role === "developer" ? "system" : item.role;
      const content = chatContent(item.content);
      if (content === "" || (Array.isArray(content) && !content.length)) continue;
      messages.push({ role, content });
    } else if (type === "function_call" || type === "custom_tool_call" || type === "local_shell_call") {
      if (!pendingCalls) {
        // Attach to a preceding assistant text message when there is one.
        const prev = messages[messages.length - 1];
        if (prev?.role === "assistant" && !prev.tool_calls && typeof prev.content === "string") pendingCalls = prev;
        else { pendingCalls = { role: "assistant", content: null }; messages.push(pendingCalls); }
        pendingCalls.tool_calls = [];
      }
      const callId = item.call_id ?? item.id ?? rid("call");
      let name = chatName(item.name, item.namespace);
      let args = item.arguments ?? "{}";
      if (type === "custom_tool_call") args = JSON.stringify({ [CUSTOM_ARG]: item.input ?? "" });
      if (type === "local_shell_call") { name = "local_shell"; args = JSON.stringify(item.action ?? {}); }
      pendingCalls.tool_calls.push({ id: callId, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });
    } else if (type === "function_call_output" || type === "custom_tool_call_output" || type === "local_shell_call_output") {
      flush();
      messages.push({ role: "tool", tool_call_id: item.call_id, content: outputText(item.output) });
    }
    // reasoning, web_search_call, compaction and other items carry nothing a chat model can use: dropped.
  }

  // Chat APIs reject a system message after the conversation has started: fold later ones into user turns.
  let seenNonSystem = false;
  for (const m of messages) {
    if (m.role !== "system") seenNonSystem = true;
    else if (seenNonSystem) { m.role = "user"; m.content = `[system note]\n${textOf(m.content)}`; }
  }

  const chat = { model: body.model, messages, stream: ctx.stream };
  if (ctx.stream) chat.stream_options = { include_usage: true };
  const tools = convertTools(toolDefs, ctx);
  if (tools.length) {
    chat.tools = tools;
    const tc = body.tool_choice;
    if (tc === "auto" || tc === "none" || tc === "required") chat.tool_choice = tc;
    else if (tc?.name) chat.tool_choice = { type: "function", function: { name: tc.name } };
    if (typeof body.parallel_tool_calls === "boolean") chat.parallel_tool_calls = body.parallel_tool_calls;
  }
  if (body.max_output_tokens) chat.max_tokens = body.max_output_tokens;
  if (typeof body.temperature === "number") chat.temperature = body.temperature;
  if (typeof body.top_p === "number") chat.top_p = body.top_p;
  const fmt = body.text?.format;
  if (fmt?.type === "json_schema") chat.response_format = { type: "json_schema", json_schema: { name: fmt.name ?? "output", schema: fmt.schema, strict: fmt.strict ?? false } };
  return { chat, ctx };
}

// ---------- response: Chat Completions -> Responses ----------

function usageOf(u) {
  const input = u?.prompt_tokens ?? 0;
  const output = u?.completion_tokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: u?.prompt_tokens_details?.cached_tokens ?? u?.prompt_cache_hit_tokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: u?.completion_tokens_details?.reasoning_tokens ?? 0 },
    total_tokens: u?.total_tokens ?? input + output,
  };
}

function toolItem(call, ctx) {
  const mapped = ctx.names.get(call.name) ?? { name: call.name, namespace: null };
  const ns = mapped.namespace ? { namespace: mapped.namespace } : {};
  const callId = call.id || rid("call");
  if (ctx.custom.has(call.name)) {
    let input = call.arguments;
    try { const j = JSON.parse(call.arguments); if (typeof j?.[CUSTOM_ARG] === "string") input = j[CUSTOM_ARG]; } catch {}
    return { type: "custom_tool_call", id: rid("ctc"), status: "completed", call_id: callId, name: mapped.name, ...ns, input };
  }
  return { type: "function_call", id: rid("fc"), status: "completed", call_id: callId, name: mapped.name, ...ns, arguments: call.arguments || "{}" };
}

function baseResponse(id, ctx, model, status) {
  return { id, object: "response", created_at: Math.floor(Date.now() / 1000), status, model: model ?? ctx.model, output: [] };
}

// Non-streaming chat JSON -> Responses JSON.
export function chatJsonToResponse(j, ctx) {
  const msg = j?.choices?.[0]?.message ?? {};
  const resp = baseResponse(rid("resp"), ctx, j?.model, "completed");
  const reasoning = msg.reasoning_content ?? msg.reasoning;
  if (reasoning) resp.output.push({ type: "reasoning", id: rid("rs"), summary: [], content: [{ type: "reasoning_text", text: reasoning }] });
  const text = textOf(msg.content);
  if (text) resp.output.push({ type: "message", id: rid("msg"), status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
  for (const tc of msg.tool_calls ?? []) resp.output.push(toolItem({ id: tc.id, name: tc.function?.name, arguments: tc.function?.arguments ?? "" }, ctx));
  resp.usage = usageOf(j?.usage);
  return resp;
}

// Streams a chat completion (SSE) as Responses events. `write(eventObject)` sends one SSE event.
export async function pipeChatStream(webBody, ctx, write) {
  const respId = rid("resp");
  let seq = 0;
  let model = ctx.model;
  const emit = (type, data) => write({ type, sequence_number: seq++, ...data });
  emit("response.created", { response: baseResponse(respId, ctx, model, "in_progress") });
  emit("response.in_progress", { response: baseResponse(respId, ctx, model, "in_progress") });

  const output = [];
  let outIndex = 0;
  let text = null;      // { id, index, buf }
  let reasoning = null; // { id, index, buf }
  const calls = new Map(); // chat tool index -> { id, name, arguments }
  let usage = null;
  let finish = null;

  const closeReasoning = () => {
    if (!reasoning) return;
    const item = { type: "reasoning", id: reasoning.id, summary: [], content: [{ type: "reasoning_text", text: reasoning.buf }] };
    emit("response.reasoning_text.done", { item_id: reasoning.id, output_index: reasoning.index, content_index: 0, text: reasoning.buf });
    emit("response.output_item.done", { output_index: reasoning.index, item });
    output.push(item);
    reasoning = null;
  };
  const closeText = () => {
    if (!text) return;
    const part = { type: "output_text", text: text.buf, annotations: [] };
    const item = { type: "message", id: text.id, status: "completed", role: "assistant", content: [part] };
    emit("response.output_text.done", { item_id: text.id, output_index: text.index, content_index: 0, text: text.buf });
    emit("response.content_part.done", { item_id: text.id, output_index: text.index, content_index: 0, part });
    emit("response.output_item.done", { output_index: text.index, item });
    output.push(item);
    text = null;
  };

  const onChunk = (j) => {
    if (j.model) model = j.model;
    if (j.usage) usage = j.usage;
    const choice = j.choices?.[0];
    if (!choice) return;
    const d = choice.delta ?? {};
    const r = d.reasoning_content ?? d.reasoning;
    if (typeof r === "string" && r) {
      if (!reasoning) {
        reasoning = { id: rid("rs"), index: outIndex++, buf: "" };
        emit("response.output_item.added", { output_index: reasoning.index, item: { type: "reasoning", id: reasoning.id, summary: [] } });
      }
      reasoning.buf += r;
      emit("response.reasoning_text.delta", { item_id: reasoning.id, output_index: reasoning.index, content_index: 0, delta: r });
    }
    if (typeof d.content === "string" && d.content) {
      closeReasoning();
      if (!text) {
        text = { id: rid("msg"), index: outIndex++, buf: "" };
        emit("response.output_item.added", { output_index: text.index, item: { type: "message", id: text.id, status: "in_progress", role: "assistant", content: [] } });
        emit("response.content_part.added", { item_id: text.id, output_index: text.index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      }
      text.buf += d.content;
      emit("response.output_text.delta", { item_id: text.id, output_index: text.index, content_index: 0, delta: d.content });
    }
    for (const tc of d.tool_calls ?? []) {
      closeReasoning();
      const k = tc.index ?? 0;
      const c = calls.get(k) ?? { id: "", name: "", arguments: "" };
      if (tc.id) c.id = tc.id;
      if (tc.function?.name) c.name += tc.function.name;
      if (tc.function?.arguments) c.arguments += tc.function.arguments;
      calls.set(k, c);
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  };

  const decoder = new TextDecoder();
  let buf = "";
  let failed = null;
  try {
    for await (const chunk of webBody) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let j;
        try { j = JSON.parse(data); } catch { continue; }
        if (j.error) { failed = j.error; break; }
        onChunk(j);
      }
      if (failed) break;
    }
  } catch (e) {
    failed = { message: String(e?.message ?? e) };
  }

  closeReasoning();
  closeText();
  for (const c of [...calls.keys()].sort((a, b) => a - b).map((k) => calls.get(k))) {
    if (!c.name) continue;
    const item = toolItem(c, ctx);
    const index = outIndex++;
    emit("response.output_item.added", { output_index: index, item: { ...item, status: "in_progress" } });
    emit("response.output_item.done", { output_index: index, item });
    output.push(item);
  }

  const resp = { ...baseResponse(respId, ctx, model, "completed"), output, usage: usageOf(usage) };
  if (failed) {
    resp.status = "failed";
    resp.error = { code: failed.code ?? "server_error", message: failed.message ?? JSON.stringify(failed) };
    emit("response.failed", { response: resp });
  } else if (finish === "length" && !calls.size) {
    resp.status = "incomplete";
    resp.incomplete_details = { reason: "max_output_tokens" };
    emit("response.incomplete", { response: resp });
  } else {
    emit("response.completed", { response: resp });
  }
  return { model, failed };
}
