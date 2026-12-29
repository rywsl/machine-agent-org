import { expect, test } from "bun:test";
import { waitsForMachineGateway } from "../src/machine-web-http";

test("Machine gateway readiness gate keeps async web routes early", () => {
  const nodePath = "/api/node/v1/";
  expect(waitsForMachineGateway("/", nodePath)).toBe(false);
  expect(waitsForMachineGateway("/assets/index.js", nodePath)).toBe(false);
  expect(waitsForMachineGateway("/api/web/bootstrap", nodePath)).toBe(false);
  expect(waitsForMachineGateway("/api/v1/browser/socket", nodePath)).toBe(false);
  expect(waitsForMachineGateway("/api/v1/machine-web/settings", nodePath)).toBe(true);
  expect(waitsForMachineGateway("/api/node/v1/socket", nodePath)).toBe(true);
  expect(waitsForMachineGateway("/orders", nodePath)).toBe(true);
  expect(waitsForMachineGateway("/readyz", nodePath)).toBe(true);
});
