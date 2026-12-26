import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export class CredentialStore {
  constructor(directory) {
    this.directory = directory;
    this.path = join(directory, "config.json");
    if (!existsSync(this.path))
      this.save({
        accessKey: "",
        secretKey: "",
        callbackSecret: "",
        openaiApiKey: "",
      });
  }
  read() {
    let value;
    try {
      value = JSON.parse(
        readFileSync(this.path, "utf8").replace(/^\uFEFF/, ""),
      );
    } catch (error) {
      if (error.code === "ENOENT") return {};
      throw Error("data/config.json 无法读取或不是有效 JSON，请检查配置文件");
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw Error("data/config.json 必须为 JSON 对象");
    for (const key of [
      "accessKey",
      "secretKey",
      "callbackSecret",
      "openaiApiKey",
    ]) {
      if (
        value[key] != null &&
        (typeof value[key] !== "string" || value[key].length > 1000)
      )
        throw Error(`config.json 中 ${key} 格式不正确`);
    }
    return value;
  }
  get() {
    const value = this.read();
    return Object.fromEntries(
      ["accessKey", "secretKey", "callbackSecret", "openaiApiKey"].map(
        (key) => [key, value[key] || ""],
      ),
    );
  }
  save(patch) {
    const value = { ...this.read(), ...patch };
    mkdirSync(this.directory, { recursive: true });
    const temporary = join(this.directory, `.config-${randomUUID()}.tmp`);
    writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, this.path);
  }
}
