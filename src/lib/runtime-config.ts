export type RuntimeRole = "web" | "worker" | "migration";
export interface ConfigurationIssue { variable: string; reason: "missing" | "invalid" }
export { runtimeConfiguration } from "./runtime-validation.mjs";
