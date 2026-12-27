import assert from "node:assert/strict";
import { test } from "node:test";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import type { DragDropEvent } from "@tauri-apps/api/webview";
import { droppedPaths, pathFileName } from "./drag-drop-paths.ts";

const position = new PhysicalPosition(0, 0);
const event = (payload: DragDropEvent) => payload;

test("drop event keeps every native file path", () => {
  assert.deepEqual(
    droppedPaths(event({ type: "drop", paths: ["/tmp/note.txt", "C:\\Users\\red\\pic.png"], position })),
    ["/tmp/note.txt", "C:\\Users\\red\\pic.png"],
  );
});

test("enter, over and leave events do not add attachments", () => {
  assert.equal(droppedPaths(event({ type: "enter", paths: ["/tmp/note.txt"], position })), undefined);
  assert.equal(droppedPaths(event({ type: "over", position })), undefined);
  assert.equal(droppedPaths(event({ type: "leave" })), undefined);
});

test("empty drop does not add attachments", () => {
  assert.equal(droppedPaths(event({ type: "drop", paths: [], position })), undefined);
});

test("native paths become file names on macOS and Windows", () => {
  assert.equal(pathFileName("/Users/red/Desktop/note.txt"), "note.txt");
  assert.equal(pathFileName("C:\\Users\\red\\pic.png"), "pic.png");
});
