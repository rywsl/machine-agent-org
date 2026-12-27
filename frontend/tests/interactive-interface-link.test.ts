import { expect, test } from "bun:test";
import { interactiveInterfaceUrlLabel, safeInteractiveInterfaceUrl } from "../src/interactive-interface-link";

test("interactive interface links accept explicit HTTP(S) URLs and reject unsafe endpoints", () => {
  expect(safeInteractiveInterfaceUrl("https://interface.example/app")).toBe("https://interface.example/app");
  expect(safeInteractiveInterfaceUrl("http://localhost:3010/preview")).toBe("http://localhost:3010/preview");
  expect(safeInteractiveInterfaceUrl("ftp://interface.example/app")).toBeUndefined();
  expect(safeInteractiveInterfaceUrl("javascript:alert(1)")).toBeUndefined();
  expect(safeInteractiveInterfaceUrl("https://user:pass@interface.example/app")).toBeUndefined();
  expect(safeInteractiveInterfaceUrl("https://interface.example/app?token=secret")).toBeUndefined();
  expect(safeInteractiveInterfaceUrl("not a URL")).toBeUndefined();
});

test("interactive interface link labels omit the default root path", () => {
  expect(interactiveInterfaceUrlLabel("https://interface.example/")).toBe("interface.example");
  expect(interactiveInterfaceUrlLabel("https://interface.example/app")).toBe("interface.example/app");
});