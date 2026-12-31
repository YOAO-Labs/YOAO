import { platform, run, spawn } from "process";

const executable = "/usr/bin/keyctl";
const label = (id: string) => `yoao-tui:${id}`;

export async function available() {
  if (platform !== "linux") return false;
  try {
    return (await run(executable, ["describe", "@u"])).code === 0;
  } catch {
    return false;
  }
}

async function find(id: string) {
  const result = await run(executable, ["search", "@u", "user", label(id)]);
  if (result.code === 0) return result.stdout.trim();
  if (/required key not available|key has expired|key has been revoked/i.test(result.stderr))
    return null;
  throw new Error("无法访问当前 Linux 用户的密钥环");
}

export async function read(id: string) {
  const serial = await find(id);
  if (serial === null) return null;
  const result = await run(executable, ["pipe", serial]);
  if (result.code !== 0) throw new Error("无法读取已保存的会话");
  return result.stdout;
}

export async function remove(id: string) {
  const serial = await find(id);
  if (serial !== null && (await run(executable, ["unlink", serial, "@u"])).code !== 0) {
    throw new Error("无法从用户密钥环删除会话");
  }
}

export function write(id: string, value: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(executable, ["padd", "user", label(id), "@u"], {
      stdin: "pipe",
      timeoutMs: 5000,
    });
    child.on("exit", ({ code }) => {
      if (code === 0) resolve();
      else reject(new Error("无法写入用户密钥环，未保持登录"));
    });
    child.write(value);
    child.end();
  });
}
