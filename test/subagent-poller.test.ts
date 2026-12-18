import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkForSubagentMessages,
  isStillWaitingTurn,
  SubagentPoller,
} from "../src/usecases/subagent-poller.js";
import {
  hasSubagentInProgressMarker,
  isSubagentDoneMarker,
  stripSubagentInProgressMarker,
} from "../src/agy-runner.js";
import { findReferencedMediaFiles } from "../src/telegram.js";
import { didExecuteImageGeneration } from "../src/usecases/image-detection.js";
import type { AgyResult } from "../src/types.js";

test("checkForSubagentMessages returns false when directory does not exist", () => {
  const fakeDbPath = path.join(os.tmpdir(), "nonexistent-" + Date.now(), "db.sqlite");
  assert.equal(checkForSubagentMessages(fakeDbPath, "conv-1"), false);
});

test("checkForSubagentMessages detects unread message files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-poll-test-"));
  try {
    const fakeDbPath = path.join(tmpDir, "db.sqlite");
    const convId = "conv-test-123";
    const messagesDir = path.join(tmpDir, "brain", convId, ".system_generated", "messages");
    fs.mkdirSync(messagesDir, { recursive: true });

    // Empty messages dir
    assert.equal(checkForSubagentMessages(fakeDbPath, convId), false);

    // Unread message file added
    const msgFile = path.join(messagesDir, "msg-001.json");
    fs.writeFileSync(msgFile, JSON.stringify({ content: "Hello from subagent" }));
    assert.equal(checkForSubagentMessages(fakeDbPath, convId), true);

    // Marked as read in read.json
    const readPath = path.join(messagesDir, "read.json");
    fs.writeFileSync(readPath, JSON.stringify({ "msg-001": true }));
    assert.equal(checkForSubagentMessages(fakeDbPath, convId), false);

    // Another unread message arrives
    const msgFile2 = path.join(messagesDir, "msg-002.json");
    fs.writeFileSync(msgFile2, JSON.stringify({ content: "Another message" }));
    assert.equal(checkForSubagentMessages(fakeDbPath, convId), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("isStillWaitingTurn returns true for pending subagent state", () => {
  const waitingResult: AgyResult = {
    text: "Subagent launched, waiting for response...",
    intermediateText: null,
    parsed: null,
    events: [],
    conversationId: "conv-1",
    model: "gemini-3.8-flash",
    usage: null,
    durationMs: 1000,
    numTurns: 1,
    toolCalls: 1,
    status: "SUCCESS",
    subagentState: {
      hasInvokedSubagent: true,
      isWaitingTurn: true,
      subagentRole: "Investigator",
    },
  };
  assert.equal(isStillWaitingTurn(waitingResult), true);
});

test("isStillWaitingTurn returns true when text contains [SUBAGENT_IN_PROGRESS]", () => {
  const inProgressResult: AgyResult = {
    text: "Status: [SUBAGENT_IN_PROGRESS]",
    intermediateText: null,
    parsed: null,
    events: [],
    conversationId: "conv-1",
    model: "gemini-3.8-flash",
    usage: null,
    durationMs: 1000,
    numTurns: 1,
    toolCalls: 0,
    status: "SUCCESS",
  };
  assert.equal(isStillWaitingTurn(inProgressResult), true);
});

test("isStillWaitingTurn returns false for finalized synthesized response", () => {
  const doneResult: AgyResult = {
    text: "Here is the completed synthesis: All 25 dependencies are updated and all tests pass.",
    intermediateText: null,
    parsed: null,
    events: [],
    conversationId: "conv-1",
    model: "gemini-3.8-flash",
    usage: { input_tokens: 1500, output_tokens: 250 },
    durationMs: 3500,
    numTurns: 2,
    toolCalls: 0,
    status: "SUCCESS",
    subagentState: {
      hasInvokedSubagent: false,
      isWaitingTurn: false,
    },
  };
  assert.equal(isStillWaitingTurn(doneResult), false);
});

test("isStillWaitingTurn ignores prose mentions of [SUBAGENT_IN_PROGRESS] and handles incremental markers", () => {
  const proseResult: AgyResult = {
    text: "Plan validé : si un autre sous-agent tourne, répondre `[SUBAGENT_IN_PROGRESS]` en fin de message.",
    intermediateText: null,
    parsed: null,
    events: [],
    conversationId: "conv-1",
    model: "gemini-helium-medium",
    usage: null,
    durationMs: 1000,
    numTurns: 1,
    toolCalls: 0,
    status: "SUCCESS",
  };
  assert.equal(isStillWaitingTurn(proseResult), false);

  const partialResult = "Résumé des mails prêt.\n\n[SUBAGENT_IN_PROGRESS]";
  assert.equal(hasSubagentInProgressMarker(partialResult), true);
  assert.equal(stripSubagentInProgressMarker(partialResult), "Résumé des mails prêt.");
  assert.equal(isSubagentDoneMarker("  [SUBAGENT_DONE]  "), true);
});

test("SubagentPoller tracks, checks, and cancels active polling per chat", () => {
  const poller = new SubagentPoller();
  assert.equal(poller.isPolling(12345), false);
  assert.equal(poller.cancelPolling(12345), false);
});

test("detects media and generated images appearing solely inside intermediateText", async () => {
  const tmpImg = path.join(os.tmpdir(), `subagent-poll-img-${Date.now()}.png`);
  fs.writeFileSync(tmpImg, "fake png content");
  try {
    const intermediateResult: AgyResult = {
      text: "The tasks have completed successfully.",
      intermediateText: `Agent executed tool. Generated image is saved at ![Output](${tmpImg})`,
      parsed: null,
      events: [],
      conversationId: "conv-sub-1",
      model: "gemini-3.8-flash",
      usage: null,
      durationMs: 1000,
      numTurns: 2,
      toolCalls: 1,
      status: "SUCCESS",
    };

    // Verify didExecuteImageGeneration catches image pattern in intermediateText
    assert.equal(didExecuteImageGeneration(intermediateResult), true);

    // Verify findReferencedMediaFiles on combined turns detects the image file
    const allTurnText = [intermediateResult.intermediateText, intermediateResult.text].filter(Boolean).join("\n\n");
    const media = await findReferencedMediaFiles(allTurnText);
    assert.equal(media.length, 1);
    assert.equal(media[0], tmpImg);
  } finally {
    fs.rmSync(tmpImg, { force: true });
  }
});
