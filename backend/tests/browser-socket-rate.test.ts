import { expect, test } from "bun:test";
import { workbenchProjectionFrameRate } from "../src/browser-socket";
import type { DesktopControl } from "../src/crossdesk-local";

const desktop = (owner: string) => ({
  matches: () => true,
  controlStatus: () => owner,
}) as unknown as DesktopControl;

test("desktop projections use the interactive cadence only during human takeover", () => {
  expect(workbenchProjectionFrameRate(desktop("free"), {account:"::mao-desktop", tab:"display"}, 0, 0)).toBe(15);
  expect(workbenchProjectionFrameRate(desktop("agent"), {account:"::mao-desktop", tab:"display"}, 0, 0)).toBe(15);
  expect(workbenchProjectionFrameRate(desktop("human"), {account:"::mao-desktop", tab:"display"}, 0, 0)).toBe(60);
});

test("browser interaction keeps its short burst rate without changing desktop watch cadence", () => {
  expect(workbenchProjectionFrameRate(undefined, undefined, 100, 200)).toBe(30);
  expect(workbenchProjectionFrameRate(undefined, undefined, 200, 200)).toBe(15);
});
