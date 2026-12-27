import { expect, test } from "bun:test";
import { interactiveInterfaceUrlLabel, safeHttpUrl, safeInteractiveInterfaceUrl } from "../src/interactive-interface-link";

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

test("runtime links accept only HTTP(S) URLs without credentials", () => {
  expect(safeHttpUrl("https://interface.example/app")?.href).toBe("https://interface.example/app");
  expect(safeHttpUrl("http://localhost:3010/preview")?.host).toBe("localhost:3010");
  expect(safeHttpUrl("javascript:alert(1)")).toBeUndefined();
  expect(safeHttpUrl("data:text/html,boom")).toBeUndefined();
  expect(safeHttpUrl("https://user:pass@interface.example/app")).toBeUndefined();
  expect(safeHttpUrl("not a URL")).toBeUndefined();
});
