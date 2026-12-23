import readline from "node:readline";
const scenario = process.argv[2];
if (process.env.NO_OPEN_BROWSER !== "1") process.exit(10);
if (process.argv[3] === "status") {
  if (process.argv.slice(4).join(" ") !== "--format json") process.exit(8);
  if (scenario === "expired-login") {
    console.log(
      JSON.stringify({
        status: "authenticated",
        isAuthenticated: true,
        hasAccessToken: true,
        hasRefreshToken: true,
        message: "Logged in (unable to fetch user details)",
      }),
    );
    process.exit(0);
  }
  if (scenario === "empty-user-info") {
    console.log(JSON.stringify({ isAuthenticated: true, hasAccessToken: true, userInfo: {} }));
    process.exit(0);
  }
  const signedIn =
    scenario !== "signed-out" &&
    !(scenario === "os-store" && process.env.AGENT_CLI_CREDENTIAL_STORE === "file");
  const userInfo = { email: "user@example.com" };
  console.log(JSON.stringify({ isAuthenticated: signedIn, hasAccessToken: signedIn, userInfo }));
  process.exit(0);
}
const needsHandshake = [
  "login-required",
  "signed-out",
  "expired-login",
  "empty-user-info",
  "login-rejected",
].includes(scenario);
let authenticated = false;
const sessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
let promptId;
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
const update = (update, id = sessionId) => ({
  method: "session/update",
  params: { sessionId: id, update },
});
const text = (sessionUpdate, text, id) =>
  update({ sessionUpdate, content: { type: "text", text } }, id);
const commands = (name, id) =>
  update(
    {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name, description: name }],
    },
    id,
  );
const frame = (...messages) =>
  process.stdout.write(
    messages.map((message) => JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n").join(""),
  );
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    if (scenario === "hang-startup") return;
    send({
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods:
          needsHandshake || scenario === "normal"
            ? [{ id: "cursor_login", name: "Cursor Login" }]
            : [],
      },
    });
  } else if (message.method === "authenticate") {
    if (
      !needsHandshake ||
      scenario === "signed-out" ||
      scenario === "expired-login" ||
      scenario === "empty-user-info" ||
      authenticated ||
      message.params.methodId !== "cursor_login"
    )
      process.exit(9);
    authenticated = true;
    send({ id: message.id, result: {} });
  } else if (message.method === "session/new" || message.method === "session/load") {
    if (
      scenario === "unauthenticated" ||
      (scenario === "os-store" && process.env.AGENT_CLI_CREDENTIAL_STORE === "file") ||
      (needsHandshake && !authenticated)
    ) {
      send({
        id: message.id,
        error: {
          code: -32000,
          message: "Authentication required. Run 'cursor-agent login' first.",
        },
      });
      return;
    }
    if (scenario === "login-rejected") {
      send({ id: message.id, error: { code: -32000, message: "Authentication still required" } });
      return;
    }
    const opened = {
      id: message.id,
      result: {
        sessionId,
        configOptions:
          scenario === "cached-models" || scenario === "changed-models" || scenario === "os-store"
            ? [
                {
                  id: "model",
                  name: "Model",
                  type: "select",
                  currentValue: "model",
                  options: [{ value: "model", name: "Model" }],
                },
              ]
            : [],
        models: { currentModelId: "model", availableModels: [{ modelId: "model", name: "Model" }] },
      },
    };
    if (scenario === "routing" && message.method === "session/load") {
      frame(
        text("user_message_chunk", "first"),
        text("user_message_chunk", "foreign prompt", "other-session"),
        text("user_message_chunk", "second"),
        text("agent_message_chunk", "replayed answer"),
        commands("review"),
        opened,
      );
    } else send(opened);
  } else if (message.method === "cursor/list_available_models") {
    if (scenario === "hang-models" || scenario === "cached-models") return;
    send({ id: message.id, error: { code: -32601, message: "Method not found" } });
  } else if (message.method === "session/set_config_option") {
    const configured = { id: message.id, result: { configOptions: [] } };
    if (scenario === "routing") {
      frame(
        text("agent_message_chunk", "idle update"),
        commands("foreign", "other-session"),
        configured,
      );
    } else if (scenario !== "hang-config") send(configured);
  } else if (message.method === "session/prompt") {
    if (scenario === "exit") {
      process.exit(7);
    }
    promptId = message.id;
    send({
      id: "permission",
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "shell-1", title: "Synthetic shell" },
        options: [{ optionId: "deny", name: "Deny", kind: "reject_once" }],
      },
    });
  } else if (message.method === "session/cancel") {
    send({ id: promptId, result: { stopReason: "cancelled" } });
  } else if (message.id === "permission") {
    if (message.result?.outcome?.optionId !== "deny") process.exit(8);
    const complete = { id: promptId, result: { stopReason: "end_turn" } };
    if (scenario === "routing") {
      frame(text("agent_message_chunk", "live answer"), commands("copy-request-id"), complete);
    } else send(complete);
  }
});
lines.on("close", () => process.exit(0));
