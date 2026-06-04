import assert from "node:assert/strict";
import test from "node:test";

import { WeixinClient } from "../dist/weixin.js";

test("sendText uses iLink sendmessage msg envelope", async () => {
  const calls = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify({ ret: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const client = new WeixinClient(
      {
        version: 1,
        baseUrl: "https://ilinkai.weixin.qq.com",
        endpointPrefix: "ilink/bot",
        botAgent: "test",
        codex: {
          codexHome: "C:/Users/Test/.codex",
          workspaceName: "clawbot-codex-gateway-project",
          workspacePath: "C:/Users/Test/.codex/clawbot-codex-gateway-project",
          modelMode: "auto",
          speedTier: "standard",
          permissionMode: "review",
          disableCodexMemories: true,
        },
      },
      {
        accountId: "bot-1",
        token: "token-1",
        label: "bot",
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    );

    await client.sendText("peer-1", "hi", "ctx-1");
  } finally {
    globalThis.fetch = previousFetch;
  }

  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.to_user_id, undefined);
  assert.equal(body.msgtype, undefined);
  assert.equal(body.msg.to_user_id, "peer-1");
  assert.equal(body.msg.context_token, "ctx-1");
  assert.equal(body.msg.message_type, 2);
  assert.equal(body.msg.message_state, 2);
  assert.equal(body.msg.item_list[0].type, 1);
  assert.equal(body.msg.item_list[0].text_item.text, "hi");
  assert.equal(typeof body.msg.client_id, "string");
  assert.ok(body.msg.client_id.length > 0);
});

test("sendTyping gets a typing ticket and sends typing state", async () => {
  const calls = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).includes("getconfig")) {
      return new Response(JSON.stringify({ ret: 0, typing_ticket: "ticket-1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ ret: 0 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const client = new WeixinClient(
      {
        version: 1,
        baseUrl: "https://ilinkai.weixin.qq.com",
        endpointPrefix: "ilink/bot",
        botAgent: "test",
        codex: {
          codexHome: "C:/Users/Test/.codex",
          workspaceName: "clawbot-codex-gateway-project",
          workspacePath: "C:/Users/Test/.codex/clawbot-codex-gateway-project",
          modelMode: "auto",
          speedTier: "standard",
          permissionMode: "review",
          disableCodexMemories: true,
        },
      },
      {
        accountId: "bot-1",
        token: "token-1",
        label: "bot",
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    );

    await client.sendTyping("peer-1", true, "ctx-1");
  } finally {
    globalThis.fetch = previousFetch;
  }

  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /getconfig$/);
  assert.match(calls[1].url, /sendtyping$/);
  const configBody = JSON.parse(calls[0].init.body);
  const typingBody = JSON.parse(calls[1].init.body);
  assert.equal(configBody.ilink_user_id, "peer-1");
  assert.equal(configBody.context_token, "ctx-1");
  assert.equal(typingBody.ilink_user_id, "peer-1");
  assert.equal(typingBody.context_token, "ctx-1");
  assert.equal(typingBody.typing_ticket, "ticket-1");
  assert.equal(typingBody.status, 1);
});
