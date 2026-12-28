import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";

export const revision = "751bff37182d3f1213fa05d7196b954e230abad9";
export const runtimeVersion = "4.3.2";
export const modelRoot = new URL("./models/", import.meta.url);
export const files = [
  ["config.json", 650, "7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7"],
  ["tokenizer_config.json", 366, "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3"],
  ["tokenizer.json", 711661, "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0"],
  ["onnx/model_quantized.onnx", 22972370, "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1"],
];

export function check(bytes, size, hash) {
  if (bytes.length !== size || createHash("sha256").update(bytes).digest("hex") !== hash) {
    throw new Error("Invalid MiniLM artifact");
  }
}

export async function verifyFiles() {
  for (const [file, size, hash] of files) {
    const location = new URL("pinned/" + file, modelRoot);
    if ((await stat(location)).size !== size) throw new Error("Unexpected MiniLM artifact size");
    check(await readFile(location), size, hash);
  }
}
