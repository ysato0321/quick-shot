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
    const payload = {
      id: "mock-1",
      choices: [
        {
          message: {
            role: "assistant",
            content: `## モック応答\n\nモデル: \`${body.model}\`\n\nシステム:\n\n${systemText}\n\n受け取った内容:\n\n${userText}`,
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
