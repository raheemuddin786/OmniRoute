import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  createStreamRepetitionDetector,
  StreamRepetitionError,
} from "../../open-sse/utils/streamRepetitionDetector.ts";

describe("streamRepetitionDetector", () => {
  test("detects repeated OpenAI delta.content phrase after minRepeats", () => {
    const detector = createStreamRepetitionDetector(10);
    const phrase = "I will stop. I will output. ";
    for (let i = 0; i < 9; i++) {
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: phrase } }] })}\n\n`;
      assert.equal(detector.note(sse), null);
    }
    const tenth = `data: ${JSON.stringify({ choices: [{ delta: { content: phrase } }] })}\n\n`;
    const detected = detector.note(tenth);
    assert.ok(detected !== null, "expected repetition loop to be detected");
    const err = new StreamRepetitionError(detected);
    assert.equal(err.name, "StreamRepetitionError");
  });

  test("does not trigger on normal varied text", () => {
    const detector = createStreamRepetitionDetector(10);
    const sentences = [
      "First I will check the file.",
      "Then I will read the config.",
      "Next I will run the tests.",
      "Finally I will commit the fix.",
    ];
    for (let i = 0; i < 20; i++) {
      const text = `${sentences[i % sentences.length]} (${i}) `;
      const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
      assert.equal(detector.note(sse), null);
    }
  });
});
