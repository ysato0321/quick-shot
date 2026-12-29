import http from "node:http";

const port = Number(process.env.PORT || 8787);

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === "GET" && req.url === "/v1/models") {
    const payload = {
      object: "list",
      data: [
        { id: "gpt-4o-mini", object: "model" },
        { id: "gpt-4.1-mini", object: "model" },
        { id: "gpt-4o", object: "model" },
      ],
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
    return;
  }
  if (req.method === "POST" && req.url === "/v1/chat/completions") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const last = body.messages?.at(-1);
    const system = body.messages?.find((message) => message.role === "system");
    const userText =
      typeof last?.content === "string"
        ? last.content
        : Array.isArray(last?.content)
          ? last.content.find((part) => part.type === "text")?.text ?? ""
          : "";
    const systemText = typeof system?.content === "string" ? system.content : "";
    const effort = typeof body.reasoning_effort === "string" ? body.reasoning_effort : "";
    const text = `## モック応答\n\nモデル: \`${body.model}\`\n\n思考 effort: \`${effort}\`\n\nシステム:\n\n${systemText}\n\n受け取った内容:\n\n${userText}`;
    if (body.model === "reject-effort" && body.reasoning_effort) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "Unsupported parameter: 'reasoning_effort' is not supported with this model.",
            type: "invalid_request_error",
            param: "reasoning_effort",
          },
        }),
      );
      return;
    }
    // 画面確認で data: を付けない生 JSON の応答も切り替えられるようにする
    if (body.rawStream) {
      res.writeHead(200, {
        "Content-Type": "text/plain",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(
        `${JSON.stringify({ content: text, finish_reason: "stop", role: "assistant" })}\n`,
      );
      res.end();
      return;
    }
    if (body.stream) {
      // SSE で分割して流す。デスクトップ版とブラウザプレビューのストリーム処理を確かめる
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (delta, finish = null) =>
        res.write(
          `data: ${JSON.stringify({ id: "mock-1", choices: [{ delta, finish_reason: finish }] })}\n\n`,
        );
      send({ role: "assistant" });
      // 画面確認で、思考中の出力が最終応答と別に届く場合を再現する
      if (body.reasoning) {
        send({ reasoning_content: "THINK-PART-1 " });
        send({ reasoning_content: "THINK-PART-2" });
        const delay = Number(body.reasoningDelay || 0);
        if (delay > 0) await new Promise((done) => setTimeout(done, delay));
      }
      for (const piece of text.match(/[\s\S]{1,24}/g) ?? []) send({ content: piece });
      send({}, "stop");
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    const payload = {
      id: "mock-1",
      choices: [
        {
          message: {
            role: "assistant",
            content: text,
          },
        },
      ],
    };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
    return;
  }
  res.writeHead(404);
  res.end("not found");
});

server.listen(port, "127.0.0.1", () => {
  console.log(`mock openai listening on http://127.0.0.1:${port}/v1`);
});
